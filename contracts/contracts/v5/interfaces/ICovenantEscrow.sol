// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface ICovenantEscrow {
    event TaskCreated(uint256 indexed taskId, address indexed client, bytes32 metaHash);
    event TaskFunded(uint256 indexed taskId, uint128 amount);
    event TaskSubmitted(uint256 indexed taskId, address indexed worker, bytes32 deliverableHash);
    event SubmissionAttested(
        uint256 indexed taskId,
        address indexed worker,
        bytes32 attestationHash,
        bytes attestation,
        string repoUrl,
        string path,
        bytes keyMaterial,
        bytes workerSignature
    );
    event TaskCompleted(uint256 indexed taskId, uint128 payout);
    event TaskFailed(uint256 indexed taskId, bytes32 reason);
    event TaskCancelled(uint256 indexed taskId);
    event TaskDisputed(uint256 indexed taskId, address indexed disputant);
    event BatchSettled(uint256 indexed settlementId, uint256 taskCount);
    event VerdictSubmitted(uint256 indexed taskId, uint8 score, uint256 nonce, bool passed, bytes32 deliverableHash);
    event TaskSettled(uint256 indexed taskId, uint128 clientPayout, uint128 workerPayout, uint16 clientBps);
    event TaskClaimedByWorker(uint256 indexed taskId, address indexed worker, uint128 payout);

    function createTask(
        address worker,
        uint128 amount,
        uint32 deadline,
        bytes32 metaHash
    ) external payable returns (uint256 taskId);

    function fundTask(uint256 taskId) external payable;
    function submitWork(
        uint256 taskId,
        SubmissionAttestation calldata att,
        string calldata repoUrl,
        string calldata path,
        bytes calldata keyMaterial,
        bytes calldata workerSignature
    ) external;
    function rejectByVerdict(uint256 taskId) external returns (uint128 refunded);
    function completeTask(uint256 taskId, bytes calldata clientSignature) external;
    function failTask(uint256 taskId, bytes32 reason) external;
    function cancelTask(uint256 taskId) external;
    function disputeTask(uint256 taskId) external;
    function batchSettle(
        uint256[] calldata taskIds,
        uint128[] calldata amounts,
        bytes[] calldata signatures
    ) external;
    /// @notice Record a verifier-signed EIP-712 verdict for a submitted task.
    function submitVerdict(
        uint256 taskId,
        uint16 score,
        uint256 nonce,
        uint64 issuedAt,
        bytes calldata verifierSignature
    ) external returns (bool passed);
    /// @notice Arbiter entry point: split the escrow, close the task, release funds.
    function settleDisputedTask(uint256 taskId, uint16 clientBps)
        external
        returns (uint128 clientPayout, uint128 workerPayout);
    /// @notice Worker-side release after the deadline, given a passing verdict.
    function claimVerifiedTask(uint256 taskId) external returns (uint128 payout);
    function getTask(uint256 taskId) external view returns (Task memory);
    function getVerdict(uint256 taskId) external view returns (Verdict memory);
    function hasPassingVerdict(uint256 taskId) external view returns (bool);
    function taskCount() external view returns (uint256);

    /// @dev The signed submission record. Mirrors CovenantEscrow.SubmissionAttestation.
    struct SubmissionAttestation {
        uint8 version;
        uint256 taskId;
        uint256 chainId;
        address escrow;
        address worker;
        bytes20 commit;
        bytes32 repoHash;
        bytes32 pathHash;
        bytes32 artifactHash;
        bytes32 keyFingerprint;
        uint8 keyScheme;
        uint64 issuedAt;
    }

    struct Verdict {
        uint8 score;
        uint64 issuedAt;
        uint256 nonce;
        bytes32 deliverableHash;
        /// @dev Threshold in force when this verdict was accepted.
        uint8 threshold;
    }

    /// @dev Status values: None 0, Created 1, Funded 2, Submitted 3, Disputed 4,
    ///      Completed 5, Failed 6, Cancelled 7, Settled 8.
    struct Task {
        address client;
        address worker;
        uint128 amount;
        uint32 deadline;
        uint8 status;
        uint8 disputeCount;
        bytes32 metaHash;
    }
}
