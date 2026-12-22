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
contract CovenantArbitration is OwnableUpgradeable, ReentrancyGuardUpgradeable, PausableUpgradeable, UUPSUpgradeable {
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
    // ── Arbiter authority: a bond at risk and a window to challenge a ruling ──
    // Appended after disputeVoidWindow; __gap shrinks by the same 14 slots.
    mapping(uint256 => uint256) public arbiterBondByDispute;
    mapping(uint256 => uint256) public ruledAt;
    mapping(uint256 => address) public challenger;
    mapping(uint256 => uint256) public challengeBond;
    mapping(uint256 => bool) public challengeOpen;
    mapping(uint256 => uint16) public finalClientBps;
    mapping(uint256 => bool) public appealResolved;
    mapping(uint256 => uint256) public appealResolvedAt;
    /// @notice Total bond money this contract holds (arbiter free balance + open challenge bonds).
    uint256 public bondsHeld;
    /// @notice The arbiter's balance held here.
    uint256 public arbiterBond;
    /// @notice How much of `arbiterBond` is committed to ruled, unsettled disputes.
    uint256 public committedBonds;
    /// @notice Delay between a ruling and the payout, and the challenge window.
    uint256 public rulingDelay;
    uint256 public minArbiterBond;
    uint256 public arbiterBondBps;
    /// @notice The unsettled dispute a task already has, if any.
    /// @dev createDispute used to accept the same task twice, so a client that lost
    ///      the receipt and retried created a second dispute while the first held the
    ///      stakes. One open dispute per task makes the retry idempotent in effect:
    ///      it reverts and names the dispute that already exists. Appended after
    ///      every existing slot - an insert in the middle would have shifted
    ///      appealResolved and the bond accounting on a live proxy.
    mapping(uint256 => uint256) public openDisputeOfTask;

    uint96 public constant MIN_STAKE = 0.001 ether;
    uint256 public constant DEFAULT_VOID_WINDOW = 14 days;
    uint256 public constant MIN_VOID_WINDOW = 1 hours;
    uint256 public constant MAX_VOID_WINDOW = 90 days;
    uint256 public constant STAKE_SLASH_BPS = 5000;
    uint256 public constant DEFAULT_RULING_DELAY = 3 days;
    uint256 public constant MIN_RULING_DELAY = 1 days;
    uint256 public constant MAX_RULING_DELAY = 30 days;
    uint256 public constant DEFAULT_MIN_ARBITER_BOND = 0.002 ether;
    uint256 public constant DEFAULT_ARBITER_BOND_BPS = 500; // 5% of the disputed amount
    uint256 public constant MAX_ARBITER_BOND_BPS = 2000;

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
    event ArbiterBondPosted(address indexed arbiter, uint256 amount);
    event ArbiterBondWithdrawn(address indexed arbiter, uint256 amount);
    event RulingChallenged(uint256 indexed disputeId, address indexed challenger, uint256 bond);
    /// @notice A challenge bond went back to the challenger because the dispute it
    ///         was filed against was voided. Nothing was decided, so nothing is
    ///         forfeited - the same rule the stakes follow.
    event ChallengeBondReturned(uint256 indexed disputeId, address indexed challenger, uint256 amount);
    /// @notice `upheld` true means the appeal kept the ruling, so the challenger paid.
    event AppealResolved(uint256 indexed disputeId, uint16 clientBps, bool upheld, uint256 slashToChallenger, uint256 slashToOther);
    event RulingDelayUpdated(uint256 delay);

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
    error ArbiterNotBonded();
    error BondTooSmall();
    error NoChallenge();
    error ChallengeAlreadyOpen();
    error ChallengePending();
    error ChallengeWindowClosed();
    error RulingDelayNotPassed();
    error AlreadyResolved();
    error ExcessiveBondWithdraw();
    error ArbiterIsParty();
    error DisputeAlreadyFiled();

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
        rulingDelay = DEFAULT_RULING_DELAY;
        minArbiterBond = DEFAULT_MIN_ARBITER_BOND;
        arbiterBondBps = DEFAULT_ARBITER_BOND_BPS;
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
        if (openDisputeOfTask[taskId] != 0) revert DisputeAlreadyFiled();

        uint256 disputeId = ++disputeCount;
        openDisputeOfTask[taskId] = disputeId;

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

        // An arbiter that is a party to the task is judging its own dispute. The
        // escrow refuses a settlement whose caller is the client or the worker, but
        // it sees this contract as the caller and never the arbiter behind it, so
        // that guard cannot close this. Same hole as a verifier passing its own
        // submission, and the same answer: refuse it here, by name.
        (address taskClient, address taskWorker, , , , , ) = _getTask(dispute.taskId);
        if (signer == taskClient || signer == taskWorker) revert ArbiterIsParty();

        // A ruling is only worth as much as the bond behind it. Without this the
        // arbiter risks nothing by awarding any split to anyone.
        uint256 required = _requiredBond(dispute.taskId);
        uint256 free = arbiterBond - committedBonds;
        if (free < required) revert ArbiterNotBonded();

        // CEI: State update
        dispute.ruling = DisputeRuling(ruling);
        dispute.splitBps = splitBps;
        ruledAt[disputeId] = block.timestamp;
        arbiterBondByDispute[disputeId] = required;
        committedBonds += required;

        emit DisputeRuled(disputeId, ruling, splitBps);
    }

    function settleDispute(uint256 disputeId) external nonReentrant whenNotPaused {
        DisputeStorage storage dispute = _disputes[disputeId];
        if (dispute.taskId == 0) revert DisputeNotFound();
        if (dispute.ruling == DisputeRuling.None) revert NotRuled();
        if (dispute.settled) revert AlreadySettled();
        // A ruling is a proposal for the length of the challenge window, not a
        // payout. An open challenge stops it outright; an appeal restarts the clock.
        if (challengeOpen[disputeId]) revert ChallengePending();
        uint256 readyAt = appealResolved[disputeId]
            ? appealResolvedAt[disputeId] + _rulingDelay()
            : ruledAt[disputeId] + _rulingDelay();
        if (block.timestamp < readyAt) revert RulingDelayNotPassed();

        // Read task from escrow
        (address client, address worker, , , uint8 status, , ) = _getTask(dispute.taskId);
        if (status != uint8(TaskStatus.Disputed)) revert NotDisputable();

        uint16 clientBps = _clientBps(disputeId, dispute);
        uint96 clientStake = dispute.clientStake;
        uint96 workerStake = dispute.workerStake;

        // CEI: state update BEFORE external calls
        dispute.settled = true;
        openDisputeOfTask[dispute.taskId] = 0;
        dispute.clientStake = 0;
        dispute.workerStake = 0;
        totalStaked -= uint256(clientStake) + uint256(workerStake);

        // The escrow owns the task money. Arbitration never pays the task amount from
        // its own balance any more: it hands the split to escrow.settleDisputedTask(),
        // which debits totalEscrowed, pays both sides and closes the task.
        (uint128 clientPayout, uint128 workerPayout) = _settleTask(dispute.taskId, clientBps);

        // The bond this ruling tied up is free again once the dispute is settled.
        _releaseArbiterBond(disputeId);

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
    ///      A void also ends everything that was hanging off the dispute: an open
    ///      challenge and the bond behind it, and the arbiter bond the ruling tied
    ///      up. Nothing was decided, so nothing is forfeited - the challenger gets
    ///      its bond back in full and the arbiter's commitment is released. Leaving
    ///      those behind was a real defect: the challenger's bond stayed counted in
    ///      `bondsHeld` (so the contract claimed to owe money it had no ledger entry
    ///      for) and the arbiter's bond stayed committed to a dispute that no longer
    ///      existed (so `withdrawArbiterBond` could never free it).
    ///      TRUST BOUNDARY: because the owner may void a challenged dispute instead of
    ///      answering the appeal, an owner can shield the arbiter from a slash a
    ///      reversal would have applied. The challenger is not out of pocket - it gets
    ///      its bond back in full - so this stays inside the owner-as-appeal-court
    ///      assumption the contract already makes elsewhere, and it is not a way for
    ///      anyone to take money. It is recorded here rather than left to be
    ///      discovered: a void ends an appeal, and the owner chooses whether it does.
    function voidDispute(uint256 disputeId) external nonReentrant {
        DisputeStorage storage dispute = _disputes[disputeId];
        if (dispute.taskId == 0) revert DisputeNotFound();
        if (dispute.settled) revert AlreadySettled();

        bool byWindow = false;
        if (msg.sender == arbiter || msg.sender == owner()) {
            // An open challenge is a question for the appeal court, and the arbiter
            // is the party that question is about. Voiding would let the arbiter
            // erase a challenge to its own ruling and keep the bond it would have
            // lost, so only the court itself (the owner) may void a challenged
            // dispute. The cost is liveness, not safety: an owner that will not
            // answer the appeal leaves it open, which is the freeze an owner can
            // already cause by not ruling.
            if (challengeOpen[disputeId] && msg.sender != owner()) revert ChallengePending();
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

        // Everything that hung off this dispute goes with it. Read the challenge
        // fields before clearing them: the bond is still in `bondsHeld` and still
        // the challenger's money until this block moves it.
        uint256 challengeStake = challengeBond[disputeId];
        address challengerAddr = challenger[disputeId];
        challengeBond[disputeId] = 0;
        challengeOpen[disputeId] = false;
        if (challengeStake > 0) bondsHeld -= challengeStake;
        // A ruling that will never settle must not keep the arbiter's bond
        // committed; `committedBonds` is what caps `withdrawArbiterBond`.
        _releaseArbiterBond(disputeId);

        dispute.settled = true;
        openDisputeOfTask[dispute.taskId] = 0;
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
        if (challengeStake > 0) {
            (bool challengerOk, ) = challengerAddr.call{value: challengeStake}("");
            require(challengerOk, "challenge bond return failed");
            emit ChallengeBondReturned(disputeId, challengerAddr, challengeStake);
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
        uint256 owed = totalStaked + bondsHeld;
        uint256 staked = owed > balance ? balance : owed;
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

    function _clientBps(uint256 disputeId, DisputeStorage storage dispute) internal view returns (uint16) {
        if (appealResolved[disputeId]) return finalClientBps[disputeId];
        return _ruledClientBps(dispute);
    }

    /// @dev The client's share implied by the ruling alone, before any appeal.
    function _ruledClientBps(DisputeStorage storage dispute) internal view returns (uint16) {
        if (dispute.ruling == DisputeRuling.ClientWins) return 10000;
        if (dispute.ruling == DisputeRuling.WorkerWins) return 0;
        return uint16(10000 - uint256(dispute.splitBps));
    }

    /// @dev Zero means "never configured", which is what an upgraded proxy holds.
    function _rulingDelay() internal view returns (uint256) {
        uint256 d = rulingDelay;
        return d == 0 ? DEFAULT_RULING_DELAY : d;
    }

    function _minArbiterBond() internal view returns (uint256) {
        uint256 b = minArbiterBond;
        return b == 0 ? DEFAULT_MIN_ARBITER_BOND : b;
    }

    function _arbiterBondBps() internal view returns (uint256) {
        uint256 b = arbiterBondBps;
        return b == 0 ? DEFAULT_ARBITER_BOND_BPS : b;
    }

    /// @dev What the arbiter must have at risk to rule this dispute.
    function _requiredBond(uint256 taskId) internal view returns (uint256) {
        (, , uint128 amount, , , , ) = _getTask(taskId);
        uint256 proportional = (uint256(amount) * _arbiterBondBps()) / 10000;
        uint256 floorBond = _minArbiterBond();
        return proportional > floorBond ? proportional : floorBond;
    }

    function _releaseArbiterBond(uint256 disputeId) internal {
        uint256 committed = arbiterBondByDispute[disputeId];
        if (committed == 0) return;
        arbiterBondByDispute[disputeId] = 0;
        committedBonds -= committed;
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


    // ═══════════════════════════════════════════════════════════════
    // Arbiter bond and the challenge window
    // ═══════════════════════════════════════════════════════════════

    /// @notice Put money behind the arbiter's rulings. Without a bond a ruling is
    ///         refused, so an arbiter that risks nothing cannot decide anything.
    function postArbiterBond() external payable nonReentrant {
        if (msg.sender != arbiter) revert NotArbiter();
        if (msg.value == 0) revert BondTooSmall();
        arbiterBond += msg.value;
        bondsHeld += msg.value;
        emit ArbiterBondPosted(msg.sender, msg.value);
    }

    /// @notice Take back bond money that is not tied to a ruled, unsettled dispute.
    function withdrawArbiterBond(uint256 amount) external nonReentrant {
        if (msg.sender != arbiter) revert NotArbiter();
        uint256 free = arbiterBond - committedBonds;
        if (amount > free) revert ExcessiveBondWithdraw();
        arbiterBond -= amount;
        bondsHeld -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "bond withdraw failed");
        emit ArbiterBondWithdrawn(msg.sender, amount);
    }

    /// @notice Either party can freeze a ruling inside the window by matching the
    ///         bond it rests on. A challenged ruling goes to the owner as the
    ///         appeal court instead of paying out.
    function challengeRuling(uint256 disputeId) external payable nonReentrant whenNotPaused {
        DisputeStorage storage dispute = _disputes[disputeId];
        if (dispute.taskId == 0) revert DisputeNotFound();
        if (dispute.settled) revert AlreadySettled();
        if (dispute.ruling == DisputeRuling.None) revert NotRuled();
        if (challengeOpen[disputeId]) revert ChallengeAlreadyOpen();
        if (appealResolved[disputeId]) revert AlreadyResolved();
        if (block.timestamp >= ruledAt[disputeId] + _rulingDelay()) revert ChallengeWindowClosed();

        (address client, address worker, , , , , ) = _getTask(dispute.taskId);
        if (msg.sender != client && msg.sender != worker) revert NotParty();
        uint256 needed = arbiterBondByDispute[disputeId];
        if (msg.value < needed) revert BondTooSmall();

        challengeOpen[disputeId] = true;
        challenger[disputeId] = msg.sender;
        challengeBond[disputeId] = msg.value;
        bondsHeld += msg.value;
        emit RulingChallenged(disputeId, msg.sender, msg.value);
    }

    /// @notice The appeal court. A reversed ruling costs the arbiter its bond; an
    ///         upheld one costs the challenger its bond. Either way the loser pays.
    /// @dev The court is held to the same rule as every other judge in the system: a
    ///      party to the task may not decide the split it is paid. The arbiter is
    ///      refused when it is a party (submitRuling), the escrow refuses a party
    ///      settlement (settleDisputedTask), and this is that rule at the highest
    ///      level. When the owner happens to be a party, the owner cannot answer the
    ///      appeal; ownership is transferable, so the court is handed to a non-party
    ///      rather than the party awarding itself the escrow. The cost of that rule
    ///      is liveness, not safety: an appeal a party-owner will not hand over stays
    ///      open, and settlement stays blocked - the same freeze an owner causes by
    ///      simply not ruling, which no contract can prevent.
    function resolveAppeal(uint256 disputeId, uint16 clientBps) external onlyOwner nonReentrant {
        if (clientBps > 10000) revert InvalidSplit();
        if (!challengeOpen[disputeId]) revert NoChallenge();
        if (appealResolved[disputeId]) revert AlreadyResolved();

        DisputeStorage storage dispute = _disputes[disputeId];
        // A voided dispute has no appeal: its challenge and its bond were returned
        // when it was voided, and there is nothing left for the court to decide.
        if (dispute.settled) revert AlreadySettled();
        (address client, address worker, , , , , ) = _getTask(dispute.taskId);
        if (msg.sender == client || msg.sender == worker) revert Unauthorized();
        uint16 ruledBps = _ruledClientBps(dispute);
        bool upheld = clientBps == ruledBps;

        uint256 arbBond = arbiterBondByDispute[disputeId];
        uint256 chBond = challengeBond[disputeId];
        challengeBond[disputeId] = 0;
        challengeOpen[disputeId] = false;
        finalClientBps[disputeId] = clientBps;
        appealResolved[disputeId] = true;
        appealResolvedAt[disputeId] = block.timestamp;
        _releaseArbiterBond(disputeId);

        address challengerAddr = challenger[disputeId];
        uint256 slashToChallenger = 0;
        uint256 slashToOther = 0;
        if (upheld) {
            // The challenge failed: its bond pays the party the ruling favoured.
            slashToOther = chBond;
            bondsHeld -= chBond;
        } else {
            // The ruling was wrong: the challenger gets its whole bond back AND the
            // arbiter pays the penalty on top. Paying the penalty out of the bond
            // first, as this used to, left the challenger with nothing of its own
            // whenever the two were equal, which is exactly the case at the floor.
            slashToChallenger = chBond < arbBond ? chBond : arbBond;
            arbiterBond -= slashToChallenger;
            bondsHeld -= chBond + slashToChallenger;
            uint256 toChallenger = chBond + slashToChallenger;
            (bool okRefund, ) = challengerAddr.call{value: toChallenger}("");
            require(okRefund, "challenge refund failed");
        }

        emit AppealResolved(disputeId, clientBps, upheld, slashToChallenger, slashToOther);

        if (slashToOther > 0) {
            address payee = ruledBps == 0 ? client : worker;
            if (payee == challengerAddr) payee = payee == client ? worker : client;
            (bool okO, ) = payee.call{value: slashToOther}("");
            require(okO, "challenge bond payout failed");
        }
    }

    /// @notice The delay between a ruling and its payout, and the window to challenge.
    function setRulingDelay(uint256 delay) external onlyOwner {
        if (delay < MIN_RULING_DELAY || delay > MAX_RULING_DELAY) revert InvalidWindow();
        rulingDelay = delay;
        emit RulingDelayUpdated(delay);
    }

    function setArbiterBondParams(uint256 floorBond, uint256 bondBps) external onlyOwner {
        if (bondBps > MAX_ARBITER_BOND_BPS) revert InvalidSplit();
        minArbiterBond = floorBond;
        arbiterBondBps = bondBps;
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

    // totalStaked, disputeVoidWindow, the 14 arbiter-authority slots and
    // openDisputeOfTask were carved out of the gap, which shrinks from 50 to 33 so
    // the contract's footprint is unchanged. Nothing above them moved.
    uint256[33] private __gap;
}
