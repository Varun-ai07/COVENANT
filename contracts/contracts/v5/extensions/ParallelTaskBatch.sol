// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "../core/CovenantEscrow.sol";

/// @title ParallelTaskBatch V5 — Parallel multi-worker task execution
/// @notice Client splits work across workers, aggregates results
/// @dev Upgradeable, CEI-compliant, batch size limits
contract ParallelTaskBatch is OwnableUpgradeable, ReentrancyGuardUpgradeable, PausableUpgradeable, UUPSUpgradeable {

    enum BatchStatus { Created, InProgress, Aggregating, Completed, Failed }

    struct TaskBatch {
        address client;
        uint256 totalBudget;
        uint256[] taskIds;
        bytes32 aggregationSpec;
        BatchStatus status;
        uint256 createdAt;
        bytes32 aggregatedResultHash;
    }

    mapping(uint256 => TaskBatch) private _batches;
    uint256 public batchCounter;

    address public escrow;
    address public agentRegistry;
    /// @notice Every batch budget this contract still holds.
    /// @dev Appended and carved out of the storage gap; see emergencyWithdraw.
    uint256 public totalHeld;
    /// @notice ETH a batch client has reclaimed from expired tasks.
    mapping(address => uint256) public claimable;
    uint256 public totalClaimable;
    /// @notice batchId => task index => whether the client reclaimed it.
    mapping(uint256 => mapping(uint256 => bool)) public taskReclaimed;
    uint256 public constant MAX_BATCH_SIZE = 50;

    event BatchCreated(uint256 indexed batchId, address indexed client, uint256 totalBudget);
    event BatchStatusUpdated(uint256 indexed batchId, BatchStatus newStatus);
    event ResultsAggregated(uint256 indexed batchId, bytes32 aggregatedResultHash);
    event EmergencyWithdraw(address indexed to, uint256 amount);

    error ZeroPayment();
    error DeadlinePast();
    error EmptyDescriptionHash();
    error AgentNotActive(address agent);
    error WorkerHasNoReputation();
    error BatchLimitExceeded(uint256 max);
    error BatchLengthMismatch();
    error InvalidTaskId(uint256 taskId);
    error NotTaskClient();
    error BatchNotInProgress();
    error InvalidBatchStatus();
    error AlreadyAggregated();
    error InsufficientFunding(uint256 provided, uint256 required);
    error NotAllSubmitted();
    error NotBatchClient();
    error DeadlineNotPassed();
    error AlreadyReclaimed();
    error TaskStillOpen();
    error NothingToWithdraw();
    error AmountTooLarge();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize(address _escrow, address _agentRegistry) public initializer {
        __Ownable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __UUPSUpgradeable_init();
        escrow = _escrow;
        agentRegistry = _agentRegistry;
    }

    function createBatch(
        address[] calldata workers,
        uint256[] calldata payments,
        uint256[] calldata deadlines,
        bytes32[] calldata descriptionHashes,
        bytes32 aggregationSpec
    ) external payable nonReentrant whenNotPaused returns (uint256) {
        uint256 len = workers.length;
        if (len == 0) revert ZeroPayment();
        if (len > MAX_BATCH_SIZE) revert BatchLimitExceeded(MAX_BATCH_SIZE);
        if (len != payments.length || len != deadlines.length || len != descriptionHashes.length) revert BatchLengthMismatch();
        if (aggregationSpec == bytes32(0)) revert EmptyDescriptionHash();

        batchCounter++;
        uint256 totalBudget;
        for (uint256 i = 0; i < len; i++) {
            totalBudget += payments[i];
        }

        if (msg.value < totalBudget) revert InsufficientFunding(msg.value, totalBudget);

        // One funded escrow task per worker, so the workers are paid by the
        // escrow on a passing verdict and the batch contract never holds their
        // money. Before this the budget sat here with no function able to pay it.
        uint256[] memory ids = new uint256[](len);
        for (uint256 i = 0; i < len; i++) {
            if (payments[i] == 0) revert ZeroPayment();
            if (payments[i] > type(uint128).max) revert AmountTooLarge();
            if (deadlines[i] > type(uint32).max) revert AmountTooLarge();
            ids[i] = CovenantEscrow(payable(escrow)).createTask{value: payments[i]}(
                workers[i],
                uint128(payments[i]),
                uint32(deadlines[i]),
                descriptionHashes[i]
            );
        }

        _batches[batchCounter] = TaskBatch({
            client: msg.sender,
            totalBudget: totalBudget,
            taskIds: ids,
            aggregationSpec: aggregationSpec,
            status: BatchStatus.InProgress,
            createdAt: block.timestamp,
            aggregatedResultHash: bytes32(0)
        });

        // Refund excess
        if (msg.value > totalBudget) {
            (bool success, ) = msg.sender.call{value: msg.value - totalBudget}("");
            require(success, "refund failed");
        }

        emit BatchCreated(batchCounter, msg.sender, totalBudget);
        emit BatchStatusUpdated(batchCounter, BatchStatus.InProgress);
        return batchCounter;
    }

    function aggregateResults(uint256 batchId) external nonReentrant {
        TaskBatch storage batch = _batches[batchId];
        if (batch.status != BatchStatus.InProgress) revert BatchNotInProgress();

        // Verify all subtasks submitted
        for (uint256 i = 0; i < batch.taskIds.length; i++) {
            // Read task from escrow
            bytes memory data = abi.encodeWithSignature("getTask(uint256)", batch.taskIds[i]);
            (bool success, bytes memory result) = escrow.staticcall(data);
            require(success, "failed to read task");
            (, , , , uint8 status, , ) = abi.decode(result, (address, address, uint128, uint32, uint8, uint8, bytes32));
            // 3 = Submitted. This checked 2 (Funded), so a batch could never
            // aggregate a single submitted task.
            if (status != 3) revert NotAllSubmitted();
        }

        // CEI: State update before external calls
        batch.status = BatchStatus.Completed;
        batch.aggregatedResultHash = keccak256(abi.encodePacked(batchId, block.timestamp));

        emit ResultsAggregated(batchId, batch.aggregatedResultHash);
    }

    /// @notice Reclaim the client's money from a batch task whose deadline passed
    ///         with no submission, and credit it to the client.
    /// @dev The batch contract is the escrow task's client, so it is the only
    ///      address that can call refundExpiredTask. Without this the budget of a
    ///      batch whose worker went silent was unreachable.
    function reclaimExpiredTask(uint256 batchId, uint256 index) external nonReentrant returns (uint128 refunded) {
        TaskBatch storage batch = _batches[batchId];
        if (batch.client != msg.sender) revert NotBatchClient();
        if (index >= batch.taskIds.length) revert InvalidTaskId(index);
        if (taskReclaimed[batchId][index]) revert AlreadyReclaimed();

        uint256 taskId = batch.taskIds[index];
        (bool ok, bytes memory result) = escrow.call(
            abi.encodeWithSignature("refundExpiredTask(uint256)", taskId)
        );
        if (!ok) {
            // Bubble the escrow's own reason (NotActionable, DeadlineNotPassed,
            // NotClient) so the client sees why the reclaim was refused.
            assembly {
                revert(add(result, 32), mload(result))
            }
        }
        if (result.length >= 32) refunded = abi.decode(result, (uint128));

        taskReclaimed[batchId][index] = true;
        if (refunded > 0) {
            claimable[msg.sender] += refunded;
            totalClaimable += refunded;
        }
    }

    /// @notice Take back everything reclaimed from this client's batches.
    function withdraw() external nonReentrant {
        uint256 amount = claimable[msg.sender];
        if (amount == 0) revert NothingToWithdraw();
        claimable[msg.sender] = 0;
        totalClaimable -= amount;
        (bool ok, ) = msg.sender.call{value: amount}("");
        require(ok, "transfer failed");
    }

    function _task(uint256 taskId) internal view returns (
        address client, address worker, uint128 amount, uint32 deadline,
        uint8 status, uint8 disputeCount, bytes32 metaHash
    ) {
        (bool success, bytes memory result) = escrow.staticcall(
            abi.encodeWithSignature("getTask(uint256)", taskId)
        );
        require(success, "failed to read task");
        (client, worker, amount, deadline, status, disputeCount, metaHash) =
            abi.decode(result, (address, address, uint128, uint32, uint8, uint8, bytes32));
    }

    /// @notice Owner can only take the surplus that no batch still holds.
    function emergencyWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert ZeroPayment();
        uint256 balance = address(this).balance;
        uint256 owed = totalHeld + totalClaimable;
        uint256 held = owed > balance ? balance : owed;
        uint256 surplus = balance - held;
        if (amount > surplus) revert InsufficientFunding(amount, surplus);
        if (amount > balance / 10) revert InsufficientFunding(amount, balance / 10);
        (bool success, ) = to.call{value: amount}("");
        require(success, "withdraw failed");
        emit EmergencyWithdraw(to, amount);
    }

    function getBatch(uint256 batchId) external view returns (TaskBatch memory) {
        return _batches[batchId];
    }

    /// @dev The escrow refunds an expired task to its client, which is this
    ///      contract. Without a receive hook that transfer fails and the money
    ///      stays locked in the escrow.
    receive() external payable {}

    function _authorizeUpgrade(address) internal override onlyOwner {}

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    // Four slots were taken above (totalHeld, claimable, totalClaimable,
    // taskReclaimed), so the gap shrinks from 50 to 46.
    uint256[46] private __gap;
}
