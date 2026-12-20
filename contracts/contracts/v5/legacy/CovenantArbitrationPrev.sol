// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/cryptography/ECDSAUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

/// @title CovenantArbitration V5 — Dispute resolution with CEI fixes
/// @notice Client/worker stake + arbiter ruling + split basis points
/// @dev Fixes V4: CEI in settleDispute, batch size limits, emergency withdrawal
contract CovenantArbitrationPrev is OwnableUpgradeable, ReentrancyGuardUpgradeable, PausableUpgradeable, UUPSUpgradeable {
    using ECDSAUpgradeable for bytes32;

    // ═══════════════════════════════════════════════════════════════
    // Types
    // ═══════════════════════════════════════════════════════════════

    enum DisputeRuling { None, ClientWins, WorkerWins, Split }
    enum TaskStatus { None, Created, Funded, Submitted, Disputed, Completed, Failed, Cancelled }

    struct DisputeStorage {
        uint256 taskId;
        address disputant;
        DisputeRuling ruling;
        /// @dev Worker's share of the award in basis points. Was uint8, which capped
        ///      every "Split" ruling at 2.55%; widened so 0-10000 is representable.
        ///      Changing the field width is a storage-layout change: this needs a
        ///      fresh deploy, not an in-place upgrade.
        uint16 splitBps;
        uint32 createdAt;
        bytes32 evidenceHash;
        uint96 clientStake;
        uint96 workerStake;
        bool settled;
    }

    // ═══════════════════════════════════════════════════════════════
    // Storage
    // ═══════════════════════════════════════════════════════════════

    mapping(uint256 => DisputeStorage) private _disputes;
    uint256 public disputeCount;

    address public escrow;
    address public arbiter;
    /// @notice Sum of every dispute stake this contract is holding.
    /// @dev Appended after `arbiter` and carved out of the storage gap. Without it
    ///      the owner could withdraw staked money through emergencyWithdraw(), whose
    ///      only brake was the 10%-per-call rate limit.
    uint256 public totalStaked;
    /// @notice How long an unruled dispute must sit before anyone may void it.
    /// @dev Added so a dispute whose arbiter never rules cannot hold both stakes
    ///      forever. Zero is read as DEFAULT_VOID_WINDOW, so a proxy upgraded from a
    ///      version without this field does not start with a zero window.
    uint256 public disputeVoidWindow;
    uint96 public constant MIN_STAKE = 0.001 ether;
    uint256 public constant DEFAULT_VOID_WINDOW = 14 days;
    uint256 public constant MIN_VOID_WINDOW = 1 hours;
    uint256 public constant MAX_VOID_WINDOW = 90 days;
    uint256 public constant STAKE_SLASH_BPS = 5000;

    // ═══════════════════════════════════════════════════════════════
    // Events
    // ═══════════════════════════════════════════════════════════════

    event DisputeCreated(uint256 indexed disputeId, uint256 indexed taskId, address indexed disputant);
    event DisputeStaked(uint256 indexed disputeId, address indexed staker, uint96 amount);
    event DisputeRuled(uint256 indexed disputeId, uint8 ruling, uint16 splitBps);
    event DisputeSettled(uint256 indexed disputeId, address client, address worker, uint128 clientPayout, uint128 workerPayout);
    /// @notice Stakes released at settlement. `slashToClient`/`slashToWorker` is the
    ///         STAKE_SLASH_BPS forfeiture paid by the losing side.
    event DisputeStakesReleased(uint256 indexed disputeId, uint256 toClient, uint256 toWorker);
    event DisputeVoided(uint256 indexed disputeId, uint256 toClient, uint256 toWorker);
    /// @notice A dispute nobody ruled on was voided by the staleness window.
    ///         `window` is the value that was in force, so the call is auditable.
    event DisputeVoidedAfterWindow(uint256 indexed disputeId, uint256 toClient, uint256 toWorker, uint256 window);
    event EmergencyWithdraw(address indexed to, uint256 amount);
    event DisputeVoidWindowUpdated(uint256 window);

    // ═══════════════════════════════════════════════════════════════
    // Errors
    // ═══════════════════════════════════════════════════════════════

    error DisputeNotFound();
    error AlreadySettled();
    error InsufficientStake();
    error NotParty();
    error NotArbiter();
    error InvalidRuling();
    error InvalidSplit();
    error AlreadyRuled();
    error InvalidArbiterSignature();
    error Unauthorized();
    error InvalidAddress();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize(address _escrow, address _arbiter) public initializer {
        if (_escrow == address(0) || _arbiter == address(0)) revert InvalidAddress();
        __Ownable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __UUPSUpgradeable_init();
        escrow = _escrow;
        arbiter = _arbiter;
        disputeVoidWindow = DEFAULT_VOID_WINDOW;
    }

    function createDispute(uint256 taskId, bytes32 evidenceHash) external nonReentrant whenNotPaused {
        // Read task from escrow (external call — acceptable here for validation)
        (address client, address worker, , , uint8 status, , ) = _getTask(taskId);

        if (status != uint8(TaskStatus.Disputed) &&
            status != uint8(TaskStatus.Submitted) &&
            status != uint8(TaskStatus.Funded)) {
            revert NotDisputable();
        }
        if (msg.sender != client && msg.sender != worker) revert NotParty();

        uint256 disputeId = ++disputeCount;

        // CEI: State update before external call
        _disputes[disputeId] = DisputeStorage({
            taskId: taskId,
            disputant: msg.sender,
            ruling: DisputeRuling.None,
            splitBps: 0,
            createdAt: uint32(block.timestamp),
            evidenceHash: evidenceHash,
            clientStake: 0,
            workerStake: 0,
            settled: false
        });

        emit DisputeCreated(disputeId, taskId, msg.sender);

        // External call AFTER state update
        if (status != uint8(TaskStatus.Disputed)) {
            _disputeTask(taskId);
        }
    }

    function stakeForDispute(uint256 disputeId) external payable nonReentrant whenNotPaused {
        DisputeStorage storage dispute = _disputes[disputeId];
        if (dispute.taskId == 0) revert DisputeNotFound();
        if (dispute.settled) revert AlreadySettled();
        if (msg.value < MIN_STAKE) revert InsufficientStake();

        (address client, address worker, , , , , ) = _getTask(dispute.taskId);

        // CEI: State update before external call
        if (msg.sender == client) {
            dispute.clientStake += uint96(msg.value);
        } else if (msg.sender == worker) {
            dispute.workerStake += uint96(msg.value);
        } else {
            revert NotParty();
        }
        totalStaked += msg.value;

        emit DisputeStaked(disputeId, msg.sender, uint96(msg.value));
    }

    function submitRuling(
        uint256 disputeId,
        uint8 ruling,
        uint16 splitBps,
        bytes calldata arbiterSignature
    ) external nonReentrant {
        if (msg.sender != arbiter) revert NotArbiter();
        if (ruling < 1 || ruling > 3) revert InvalidRuling();
        if (splitBps > 10000) revert InvalidSplit(); // reachable now that splitBps is uint16

        DisputeStorage storage dispute = _disputes[disputeId];
        if (dispute.taskId == 0) revert DisputeNotFound();
        if (dispute.ruling != DisputeRuling.None) revert AlreadyRuled();
        // A closed dispute must not accept a new ruling: the stakes are already back
        // with their owners and a late ruling would describe a settlement that never
        // happened.
        if (dispute.settled) revert AlreadySettled();

        // Verify arbiter signature
        // splitBps is packed as uint16 so the arbiter can rule any 0-10000 split.
        bytes32 message = keccak256(abi.encodePacked(disputeId, ruling, splitBps, block.chainid, address(this)));
        bytes32 ethSignedHash = message.toEthSignedMessageHash();
        address signer = ethSignedHash.recover(arbiterSignature);
        if (signer != arbiter) revert InvalidArbiterSignature();

        // CEI: State update
        dispute.ruling = DisputeRuling(ruling);
        dispute.splitBps = splitBps;

        emit DisputeRuled(disputeId, ruling, splitBps);
    }

    function settleDispute(uint256 disputeId) external nonReentrant whenNotPaused {
        DisputeStorage storage dispute = _disputes[disputeId];
        if (dispute.taskId == 0) revert DisputeNotFound();
        if (dispute.ruling == DisputeRuling.None) revert NotRuled();
        if (dispute.settled) revert AlreadySettled();

        // Read task from escrow
        (address client, address worker, , , uint8 status, , ) = _getTask(dispute.taskId);
        if (status != uint8(TaskStatus.Disputed)) revert NotDisputable();

        uint16 clientBps = _clientBps(dispute);
        uint96 clientStake = dispute.clientStake;
        uint96 workerStake = dispute.workerStake;

        // CEI: state update BEFORE external calls
        dispute.settled = true;
        dispute.clientStake = 0;
        dispute.workerStake = 0;
        totalStaked -= uint256(clientStake) + uint256(workerStake);

        // The escrow owns the task money. Arbitration never pays the task amount from
        // its own balance any more: it hands the split to escrow.settleDisputedTask(),
        // which debits totalEscrowed, pays both sides and closes the task.
        (uint128 clientPayout, uint128 workerPayout) = _settleTask(dispute.taskId, clientBps);

        // Stakes this contract is holding go back to the people who staked them.
        (uint256 toClient, uint256 toWorker) = _stakePayouts(clientBps, clientStake, workerStake);

        if (toClient > 0) {
            (bool clientOk, ) = client.call{value: toClient}("");
            require(clientOk, "client stake return failed");
        }
        if (toWorker > 0) {
            (bool workerOk, ) = worker.call{value: toWorker}("");
            require(workerOk, "worker stake return failed");
        }

        emit DisputeSettled(disputeId, client, worker, clientPayout, workerPayout);
        emit DisputeStakesReleased(disputeId, toClient, toWorker);
    }

    /// @notice Release dispute stakes when the underlying task can no longer be
    ///         settled by ruling (it was completed, cancelled or refunded elsewhere).
    /// @dev Without this, a dispute filed against a task that later resolved would
    ///      hold both stakes forever. Pays every stake back in full; no task money
    ///      moves here.
    /// @notice Release both stakes of a dispute that will not be settled by a ruling.
    /// @dev Two callers can reach this:
    ///      - the arbiter or the owner, once the task has left Disputed by another
    ///        route (the escrow owner settling it directly);
    ///      - anyone, once `disputeVoidWindow` has passed since the dispute was
    ///        created and no ruling was recorded. This is the escape hatch for a
    ///        dispute whose arbiter never rules: without it both stakes were locked
    ///        forever, because the only other exit from Disputed needs a ruling.
    ///      Voiding returns the stakes. The escrow task itself is NOT resolved: it
    ///      stays Disputed, and the escrow owner settles it through
    ///      CovenantEscrow.settleDisputedTask(). Nobody should read a void as the
    ///      task having been decided.
    function voidDispute(uint256 disputeId) external nonReentrant {
        DisputeStorage storage dispute = _disputes[disputeId];
        if (dispute.taskId == 0) revert DisputeNotFound();
        if (dispute.settled) revert AlreadySettled();

        bool byWindow = false;
        if (msg.sender == arbiter || msg.sender == owner()) {
            // Unchanged rule: a live dispute is settled through a ruling, not voided.
            (, , , , uint8 status, , ) = _getTask(dispute.taskId);
            if (status == uint8(TaskStatus.Disputed)) revert NotDisputable();
        } else {
            // Staleness window. A recorded ruling always wins: the dispute has a
            // decision, so it must be settled, not voided.
            if (dispute.ruling != DisputeRuling.None) revert NotArbiter();
            if (block.timestamp < uint256(dispute.createdAt) + _voidWindow()) revert VoidWindowNotPassed();
            byWindow = true;
        }

        (address client, address worker, , , , , ) = _getTask(dispute.taskId);

        uint96 clientStake = dispute.clientStake;
        uint96 workerStake = dispute.workerStake;

        dispute.settled = true;
        dispute.clientStake = 0;
        dispute.workerStake = 0;
        totalStaked -= uint256(clientStake) + uint256(workerStake);

        if (clientStake > 0) {
            (bool clientOk, ) = client.call{value: clientStake}("");
            require(clientOk, "client stake return failed");
        }
        if (workerStake > 0) {
            (bool workerOk, ) = worker.call{value: workerStake}("");
            require(workerOk, "worker stake return failed");
        }

        emit DisputeVoided(disputeId, clientStake, workerStake);
        if (byWindow) {
            emit DisputeVoidedAfterWindow(disputeId, clientStake, workerStake, _voidWindow());
        }
    }

    // ═══════════════════════════════════════════════════════════════
    // Emergency (V5 addition)
    // ═══════════════════════════════════════════════════════════════

    /// @notice Owner can only ever take the surplus that is not owed to a stake.
    /// @dev Same rule the escrow and the identity already enforce: the ceiling is
    ///      balance - totalStaked, which is zero while dispute money is held here.
    function emergencyWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 balance = address(this).balance;
        uint256 staked = totalStaked > balance ? balance : totalStaked;
        uint256 surplus = balance - staked;
        if (amount > surplus) revert ExcessiveWithdraw();
        if (amount > balance / 10) revert ExcessiveWithdraw();
        (bool success, ) = to.call{value: amount}("");
        require(success, "emergency withdraw failed");
        emit EmergencyWithdraw(to, amount);
    }

    // ═══════════════════════════════════════════════════════════════
    // Internal helpers
    // ═══════════════════════════════════════════════════════════════

    function _getTask(uint256 taskId) internal view returns (
        address client, address worker, uint128 amount, uint32 deadline,
        uint8 status, uint8 disputeCount, bytes32 metaHash
    ) {
        // Interface call to escrow
        bytes memory data = abi.encodeWithSignature("getTask(uint256)", taskId);
        (bool success, bytes memory result) = escrow.staticcall(data);
        require(success, "failed to read task");
        (client, worker, amount, deadline, status, disputeCount, metaHash) = abi.decode(result, (address, address, uint128, uint32, uint8, uint8, bytes32));
    }

    function _disputeTask(uint256 taskId) internal {
        bytes memory data = abi.encodeWithSignature("disputeTask(uint256)", taskId);
        (bool success, ) = escrow.call(data);
        require(success, "failed to dispute task");
    }

    function _failTask(uint256 taskId, bytes32 reason) internal {
        bytes memory data = abi.encodeWithSignature("failTask(uint256,bytes32)", taskId, reason);
        (bool success, ) = escrow.call(data);
        require(success, "failed to fail task");
    }

    /// @dev The client's share of the award, on the escrow's 0-10000 clientBps scale.
    ///      `dispute.splitBps` keeps its historical meaning: the WORKER's share.
    /// @dev Zero means "never configured", which is what an upgraded proxy holds.
    function _voidWindow() internal view returns (uint256) {
        uint256 configured = disputeVoidWindow;
        return configured == 0 ? DEFAULT_VOID_WINDOW : configured;
    }

    function _clientBps(DisputeStorage storage dispute) internal view returns (uint16) {
        if (dispute.ruling == DisputeRuling.ClientWins) return 10000;
        if (dispute.ruling == DisputeRuling.WorkerWins) return 0;
        return uint16(10000 - uint256(dispute.splitBps));
    }

    /// @notice The worker's share of a Split award, in basis points.
    function splitBpsOf(uint256 disputeId) external view returns (uint16) {
        return _disputes[disputeId].splitBps;
    }

    /// @dev Hand the split to the escrow, which owns the money and the accounting.
    function _settleTask(uint256 taskId, uint16 clientBps) internal returns (uint128 clientPayout, uint128 workerPayout) {
        bytes memory data = abi.encodeWithSignature("settleDisputedTask(uint256,uint16)", taskId, clientBps);
        (bool success, bytes memory result) = escrow.call(data);
        require(success, "escrow settlement failed");
        if (result.length >= 64) {
            (clientPayout, workerPayout) = abi.decode(result, (uint128, uint128));
        }
    }

    /// @dev Stake returns. A clear winner takes STAKE_SLASH_BPS of the loser's stake;
    ///      a split award returns both stakes untouched.
    function _stakePayouts(uint16 clientBps, uint96 clientStake, uint96 workerStake)
        internal
        pure
        returns (uint256 toClient, uint256 toWorker)
    {
        if (clientBps == 10000) {
            uint256 slash = (uint256(workerStake) * STAKE_SLASH_BPS) / 10000;
            toClient = uint256(clientStake) + slash;
            toWorker = uint256(workerStake) - slash;
        } else if (clientBps == 0) {
            uint256 slash = (uint256(clientStake) * STAKE_SLASH_BPS) / 10000;
            toWorker = uint256(workerStake) + slash;
            toClient = uint256(clientStake) - slash;
        } else {
            toClient = clientStake;
            toWorker = workerStake;
        }
    }

    // ═══════════════════════════════════════════════════════════════
    // View functions
    // ═══════════════════════════════════════════════════════════════

    function getDispute(uint256 disputeId) external view returns (DisputeStorage memory) {
        return _disputes[disputeId];
    }

    // ═══════════════════════════════════════════════════════════════
    // Admin functions
    // ═══════════════════════════════════════════════════════════════

    function setArbiter(address _arbiter) external onlyOwner { if (_arbiter == address(0)) revert InvalidAddress(); arbiter = _arbiter; }
    function setEscrow(address _escrow) external onlyOwner { if (_escrow == address(0)) revert InvalidAddress(); escrow = _escrow; }

    /// @notice How long an unruled dispute must sit before anyone may void it.
    /// @dev Bounded on both sides: a window below an hour makes a live dispute
    ///      voidable while the arbiter is still working, and one above 90 days is
    ///      indistinguishable from the stakes being stuck.
    function setDisputeVoidWindow(uint256 window) external onlyOwner {
        if (window < MIN_VOID_WINDOW || window > MAX_VOID_WINDOW) revert InvalidWindow();
        disputeVoidWindow = window;
        emit DisputeVoidWindowUpdated(window);
    }

    // Custom errors
    error NotDisputable();
    error ExcessiveWithdraw();
    error NotRuled();
    error VoidWindowNotPassed();
    error InvalidWindow();
    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }
    receive() external payable {}

    function _authorizeUpgrade(address) internal override onlyOwner {}

    // Two slots were taken above (totalStaked, disputeVoidWindow), so the gap
    // shrinks from 50 to 48 and the contract's footprint is unchanged.
    uint256[48] private __gap;
}
