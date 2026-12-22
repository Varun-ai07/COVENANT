// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/cryptography/ECDSAUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/utils/cryptography/EIP712Upgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";
import "../interfaces/ICovenantIdentity.sol";

/// @title CovenantEscrow V5 — Core trust primitive with CEI fixes and batch support
/// @notice ~40K gas for create+fund, 96 bytes per task, batch settlement with limits
/// @dev Fixes V4: CEI pattern, batch size limits, emergency withdrawal, proper access control
/// @dev V5.1 (fix/thesis): release requires a verifier-signed quality verdict, task
///      completion moves reputation in CovenantIdentity, and disputes settle through
///      settleDisputedTask() instead of paying from the arbitration contract's balance.
contract CovenantEscrow is OwnableUpgradeable, ReentrancyGuardUpgradeable, PausableUpgradeable, EIP712Upgradeable, UUPSUpgradeable {
    using ECDSAUpgradeable for bytes32;

    // ═══════════════════════════════════════════════════════════════
    // Types
    // ═══════════════════════════════════════════════════════════════

    /// @dev `Settled` is appended so every pre-existing status keeps its numeric
    ///      value; off-chain clients that switch on the old set keep working.
    enum TaskStatus { None, Created, Funded, Submitted, Disputed, Completed, Failed, Cancelled, Settled }

    struct TaskStorage {
        address client;
        address worker;
        uint128 amount;
        uint32 deadline;
        TaskStatus status;
        uint8 disputeCount;
        bytes32 metaHash;
    }

    /// @notice What the worker delivered, in a form a stranger can check.
    /// @dev Every field is recomputable from public data. `commit` and
    ///      `artifactHash` come from the repository (the second is the tree id at
    ///      commit:path), `repoHash` and `pathHash` are keccak of the strings the
    ///      submission event carries, and `keyFingerprint` is sha256 of the commit
    ///      key that event carries too. The event repeats the strings because they
    ///      are the evidence: each one has to hash to the value stored here, so a
    ///      submitter cannot put one repository in the event and another in the
    ///      attestation. `worker` is the address whose key signs this struct, which
    ///      is what ties the commit key to a CovenantIdentity.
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

    /// @notice The verifier's signed judgement about one submission.
    /// @dev `threshold` is the escrow's bar at the moment the verdict was accepted.
    ///      Judging against this snapshot rather than the live threshold means a
    ///      later policy change cannot strand a task that already passed: raising
    ///      the bar used to make an accepted 75/100 verdict permanently
    ///      unreleasable, with no way to obtain a new verdict and no signal to
    ///      anyone. New submissions are judged against the new bar.
    struct VerdictRecord {
        uint8 score;
        uint64 issuedAt;
        uint256 nonce;
        bytes32 deliverableHash;
        uint8 threshold;
        /// @notice The address that signed this verdict.
        /// @dev Appended, so every field above keeps its slot: signer packs into the
        ///      word after deliverableHash, beside threshold (1 + 20 bytes), and a
        ///      verdict written before this field existed reads back a zero signer. A
        ///      verdict that does not name its signer cannot be audited later, and a
        ///      zero signer is not a passing verdict, so old entries fail closed.
        address signer;
    }

    // ═══════════════════════════════════════════════════════════════
    // Storage
    // ═══════════════════════════════════════════════════════════════

    mapping(uint256 => TaskStorage) private _tasks;
    uint256 public taskCount;

    address public identity;
    address public authorizedSettlement;
    address public authorizedArbitration;

    /// @notice Sum of every task amount still held for a client or worker.
    /// @dev The owner may never withdraw into this amount; see emergencyWithdraw().
    ///      Added in slot 5, so the storage gap below shrinks by one slot.
    uint256 public totalEscrowed;

    /// @notice Address whose EIP-712 signature makes a verdict authoritative.
    /// @dev Fail-closed: while this is zero no task can be released.
    address public verifier;

    /// @notice Minimum verdict score (0-100) that allows a release. Default 70.
    uint8 public verificationThreshold;

    /// @dev Latest accepted verdict per task. Only the highest nonce counts, so a
    ///      verdict cannot be replayed, and the digest binds taskId + deliverable.
    mapping(uint256 => VerdictRecord) private _verdicts;
    /// @dev Highest verdict nonce consumed per task.
    mapping(uint256 => uint256) public verdictNonce;

    /// @notice Bumped every time the owner rotates the verifier.
    /// @dev Rotation is the only response to a compromised verifier key, so it has
    ///      to withdraw that key's authority over money it has not yet released.
    ///      A verdict carries the epoch it was accepted in, and only a verdict from
    ///      the live epoch can release or refund. Comparing the epoch rather than
    ///      only the signer address also means rotating back to a key that was
    ///      replaced does not revive the verdicts it issued while compromised.
    uint256 public verifierEpoch;
    /// @notice The verifier epoch a task's verdict was accepted in.
    mapping(uint256 => uint256) public verdictEpoch;

    uint256 public constant MIN_DEADLINE = 1 hours;
    uint256 public constant MAX_DEADLINE = 365 days;
    uint256 public constant MAX_BATCH_SIZE = 20;

    /// @notice A verdict older than this is refused at submission time.
    uint256 public constant VERDICT_MAX_AGE = 1 days;
    /// @notice Tolerated clock skew for a verdict stamped in the future.
    uint256 public constant VERDICT_FUTURE_SKEW = 5 minutes;
    /// @notice Highest score a verifier may report.
    uint16 public constant MAX_SCORE = 100;
    /// @notice The one score that means "the verifier passed this".
    /// @dev The verifier bands are 0-39 fail, 40-69 inconclusive, 80-100 pass
    ///      (mcp/src/lib/verify.ts: FAIL_BAND_MAX 39, INCONCLUSIVE_BAND_MAX 69,
    ///      PASS_BAND_MIN 80). This is PASS_BAND_MIN: the lowest score the verifier
    ///      can ever call a pass, and therefore the only pass line that agrees with
    ///      it in both directions. A line below it pays for a score the verifier
    ///      calls an inconclusive or a failure - a 75 is above 70 and is not a pass
    ///      in its book - and a line above it refuses every legitimate pass.
    uint8 public constant PASS_SCORE = 80;

    /// @notice The bar. It is PASS_SCORE and cannot be moved off it.
    uint8 public constant DEFAULT_VERIFICATION_THRESHOLD = PASS_SCORE;

    // ── Reputation deltas (see README "Reputation") ────────────────
    int16 public constant WORKER_COMPLETION_BONUS = 50;
    int16 public constant CLIENT_COMPLETION_BONUS = 10;
    int16 public constant WORKER_FAILURE_PENALTY = -100;
    /// @dev Dispute deltas interpolate linearly on the worker's share of the award:
    ///      workerBps = 0    → worker -100, client +10
    ///      workerBps = 10000 → worker +50, client -50
    int16 public constant WORKER_DISPUTE_BONUS = 50;
    int16 public constant WORKER_DISPUTE_PENALTY = 100;
    int16 public constant CLIENT_DISPUTE_BONUS = 10;
    int16 public constant CLIENT_DISPUTE_PENALTY = 50;

    bytes32 public constant REASON_TASK_COMPLETED = keccak256("TASK_COMPLETED");
    bytes32 public constant REASON_TASK_FAILED = keccak256("TASK_FAILED");
    bytes32 public constant REASON_TASK_EXPIRED = keccak256("TASK_EXPIRED");
    bytes32 public constant REASON_DISPUTE_SETTLED = keccak256("DISPUTE_SETTLED");
    bytes32 public constant REASON_VERDICT_REJECTED = keccak256("VERDICT_REJECTED");

    /// @notice EIP-712 type of a verdict. `deliverableHash` is the task's metaHash,
    ///         so a verdict for one submission can never release a different one.
    bytes32 public constant VERDICT_TYPEHASH = keccak256(
        "Verdict(uint256 taskId,address worker,bytes32 deliverableHash,uint16 score,uint256 nonce,uint64 issuedAt)"
    );

    /// @notice EIP-712 type of a submission attestation, signed by the worker.
    /// @dev Same domain as a verdict, different type, so a verdict signature can
    ///      never be replayed as a submission and the other way round.
    bytes32 public constant SUBMISSION_TYPEHASH = keccak256(
        "Submission(uint8 version,uint256 taskId,uint256 chainId,address escrow,address worker,bytes20 commit,bytes32 repoHash,bytes32 pathHash,bytes32 artifactHash,bytes32 keyFingerprint,uint8 keyScheme,uint64 issuedAt)"
    );

    /// @notice Only attestation layout this contract accepts.
    uint8 public constant ATTESTATION_VERSION = 1;
    /// @notice An attestation older than this is refused at submission time.
    uint256 public constant ATTESTATION_MAX_AGE = 1 days;
    /// @notice Tolerated clock skew for an attestation stamped in the future.
    uint256 public constant ATTESTATION_FUTURE_SKEW = 5 minutes;

    // ═══════════════════════════════════════════════════════════════
    // Events
    // ═══════════════════════════════════════════════════════════════

    event TaskCreated(uint256 indexed taskId, address indexed client, bytes32 metaHash);
    /// @notice The brief the task was created with, restated in the submission block.
    /// @dev `submitWork` overwrites `task.metaHash` with the attestation hash, so
    ///      after a submission `getTask` no longer reports what the client asked
    ///      for. The creation value then survives only in the TaskCreated log of
    ///      the creation block, which a verifier can reach only through a block
    ///      search it has to bound. Emitting it here, in the block a verifier
    ///      already looks at for the submission, puts the commitment where it is
    ///      read: one event, no storage slot, no new selector, nothing to
    ///      migrate. A task created before this event existed has only its
    ///      TaskCreated log, and a reader that does not find this event has to
    ///      fall back to that and say which path it took.
    event TaskBriefBound(uint256 indexed taskId, bytes32 briefHash);
    event TaskFunded(uint256 indexed taskId, uint128 amount);
    event TaskSubmitted(uint256 indexed taskId, address indexed worker, bytes32 deliverableHash);
    /// @notice The portable record of a submission.
    /// @dev `attestation` is abi.encode(SubmissionAttestation) and hashes to
    ///      `attestationHash`, which is also the task's metaHash and the value a
    ///      verdict binds. `repoUrl`, `path` and `keyMaterial` are the evidence the
    ///      hashes in the attestation commit to, and `workerSignature` is the
    ///      worker's EIP-712 signature over it, so a verifier that was never part
    ///      of this submission can check all of it from the log alone.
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
    event BatchSettled(uint256 totalSettled, uint256 count);
    event RefundIssued(address indexed to, uint256 amount);
    event EmergencyWithdraw(address indexed to, uint256 amount);
    event VerdictSubmitted(uint256 indexed taskId, uint8 score, uint256 nonce, bool passed, bytes32 deliverableHash);
    event VerifierUpdated(address indexed verifier);
    event VerificationThresholdUpdated(uint8 threshold);
    /// @notice Emitted when the identity contract refused a reputation write.
    /// @dev The payout already happened; a refusal is logged, never fatal.
    event ReputationUpdateSkipped(address indexed agent, int16 delta, bytes32 reason);
    event TaskSettled(uint256 indexed taskId, uint128 clientPayout, uint128 workerPayout, uint16 clientBps);
    /// @notice The worker released their own escrow because the client did not.
    event TaskClaimedByWorker(uint256 indexed taskId, address indexed worker, uint128 payout);

    // ═══════════════════════════════════════════════════════════════
    // Errors
    // ═══════════════════════════════════════════════════════════════

    error DeadlineTooSoon();
    error DeadlineTooFar();
    error InsufficientValue();
    error NotCreatable();
    error NotClient();
    error NotWorker();
    error NotParty();
    error DeadlineExceeded();
    error DeadlineNotPassed();
    error NotSubmitted();
    error NotFunded();
    error NotDisputable();
    error Unauthorized();
    error InvalidClientSignature();
    error BatchTooLarge();
    error BatchLengthMismatch();
    error Overpayment();
    error InvalidAddress();
    error NoPassingVerdict();
    error InvalidVerdictSignature();
    error VerdictNonceUsed();
    error InvalidScore();
    error VerdictNotFresh();
    error NotVerifier();
    error InvalidBps();
    error NotDisputed();
    error InvalidAmount();
    error EmptyBatch();
    error AttestationRequired();
    error InvalidAttestation();
    error InvalidAttestationSignature();
    error AttestationNotFresh();
    error NoVerdict();
    error VerdictPassed();
    error VerifierIsParty();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize(address _identity) public initializer {
        if (_identity == address(0)) revert InvalidAddress();
        __Ownable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __UUPSUpgradeable_init();
        __EIP712_init("CovenantEscrow", "5");
        identity = _identity;
        verificationThreshold = DEFAULT_VERIFICATION_THRESHOLD;
        verifierEpoch = 1;
    }

    // ═══════════════════════════════════════════════════════════════
    // Task lifecycle
    // ═══════════════════════════════════════════════════════════════

    function createTask(
        address worker,
        uint128 amount,
        uint32 deadline,
        bytes32 metaHash
    ) external payable nonReentrant whenNotPaused returns (uint256 taskId) {
        if (deadline < block.timestamp + MIN_DEADLINE) revert DeadlineTooSoon();
        if (deadline > block.timestamp + MAX_DEADLINE) revert DeadlineTooFar();
        // A zero-amount task is a free option on a worker's time: it can never pay
        // anyone, yet it looks funded. Refuse it.
        if (amount == 0) revert InvalidAmount();
        // With no worker there is nothing to pay yet. Taking the money here and
        // again in fundTask() charged the client twice for one task: the second
        // amount was counted in totalEscrowed but no task ever released it, so it
        // was locked forever (emergencyWithdraw cannot reach it). The no-worker
        // path only reserves the slot; fundTask() moves the money once.
        if (worker == address(0)) {
            if (msg.value != 0) revert Overpayment();
        } else if (msg.value < amount) {
            revert InsufficientValue();
        }

        taskId = ++taskCount;

        // CEI: Update state BEFORE external calls
        _tasks[taskId] = TaskStorage({
            client: msg.sender,
            worker: worker,
            amount: amount,
            deadline: deadline,
            status: worker != address(0) ? TaskStatus.Funded : TaskStatus.Created,
            disputeCount: 0,
            metaHash: metaHash
        });

        if (worker != address(0)) totalEscrowed += amount;

        emit TaskCreated(taskId, msg.sender, metaHash);

        if (worker != address(0)) {
            emit TaskFunded(taskId, amount);
        }

        // Refund excess (CEI: state already updated)
        if (msg.value > amount) {
            (bool refundSuccess, ) = msg.sender.call{value: msg.value - amount}("");
            require(refundSuccess, "refund failed");
            emit RefundIssued(msg.sender, msg.value - amount);
        }
    }

    function fundTask(uint256 taskId) external payable nonReentrant whenNotPaused {
        TaskStorage storage task = _tasks[taskId];
        if (task.status != TaskStatus.Created) revert NotCreatable();
        if (task.client != msg.sender) revert NotClient();
        if (msg.value < task.amount) revert InsufficientValue();

        // CEI: State update before external call
        task.status = TaskStatus.Funded;
        totalEscrowed += task.amount;
        emit TaskFunded(taskId, task.amount);

        if (msg.value > task.amount) {
            (bool refundSuccess, ) = msg.sender.call{value: msg.value - task.amount}("");
            require(refundSuccess, "refund failed");
            emit RefundIssued(msg.sender, msg.value - task.amount);
        }
    }

    /// @notice Worker submits the deliverable with an attestation anyone can check.
    /// @dev The previous signature took a bare bytes32, which recorded a hash of a
    ///      string and proved nothing: a registered worker could name a public
    ///      repository at a real commit, the verifier would clone it, and the escrow
    ///      would pay for work the worker never did. Now the worker signs a struct
    ///      that names the commit, the repository and the tree that will be scored,
    ///      and the strings needed to check it travel in the event beside it.
    function submitWork(
        uint256 taskId,
        SubmissionAttestation calldata att,
        string calldata repoUrl,
        string calldata path,
        bytes calldata keyMaterial,
        bytes calldata workerSignature
    ) external nonReentrant {
        TaskStorage storage task = _tasks[taskId];
        if (task.status != TaskStatus.Funded) revert NotFunded();
        if (task.worker != msg.sender) revert NotWorker();
        if (block.timestamp > task.deadline) revert DeadlineExceeded();

        _checkAttestation(att, taskId, repoUrl, path, keyMaterial, workerSignature);

        bytes32 attestationHash = keccak256(abi.encode(att));

        // The commitment the client made at creation, emitted before the line
        // below destroys it. Read from storage, not from an argument, so what is
        // announced is exactly the value the task was created with.
        emit TaskBriefBound(taskId, task.metaHash);

        // CEI: state before the events, as everywhere else in this contract.
        task.status = TaskStatus.Submitted;
        task.metaHash = attestationHash;

        emit TaskSubmitted(taskId, msg.sender, attestationHash);
        emit SubmissionAttested(
            taskId,
            msg.sender,
            attestationHash,
            abi.encode(att),
            repoUrl,
            path,
            keyMaterial,
            workerSignature
        );
    }

    /// @notice The pre-attestation submission path. It refuses, by design.
    /// @dev Kept so an old client gets a named error instead of a bare fallback
    ///      revert. There is no way to submit without an attestation: a hash of a
    ///      URL is derivable from the public URL itself, so accepting one would
    ///      leave the authorship hole open for anyone who used the old call.
    function submitWork(uint256, bytes32) external pure {
        revert AttestationRequired();
    }

    /// @notice The EIP-712 digest a worker signs for a submission.
    /// @dev Exposed so a client never has to reimplement the encoding, and so a
    ///      third party can check a signature without trusting this contract's ABI.
    function submissionDigest(SubmissionAttestation calldata att) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                SUBMISSION_TYPEHASH,
                att.version,
                att.taskId,
                att.chainId,
                att.escrow,
                att.worker,
                att.commit,
                att.repoHash,
                att.pathHash,
                att.artifactHash,
                att.keyFingerprint,
                att.keyScheme,
                att.issuedAt
            )
        );
        return _hashTypedDataV4(structHash);
    }

    /// @notice Release escrow to the worker.
    /// @dev Requires a verifier verdict at or above `verificationThreshold` for the
    ///      deliverable that is currently submitted. Without one this reverts: the
    ///      client's signature alone used to be enough, which is how a 68/100 repo
    ///      got paid. There is no client override; a client who wants to pay despite
    ///      a failing verdict must settle through arbitration (settleDisputedTask).
    function completeTask(uint256 taskId, bytes calldata clientSignature) external nonReentrant {
        TaskStorage storage task = _tasks[taskId];
        if (task.status != TaskStatus.Submitted) revert NotSubmitted();
        _requirePassingVerdict(taskId, task);

        // Verify client signature (off-chain approval)
        bytes32 message = keccak256(abi.encodePacked(taskId, block.chainid, address(this)));
        bytes32 ethSignedHash = message.toEthSignedMessageHash();
        address signer = ethSignedHash.recover(clientSignature);
        if (signer != task.client) revert InvalidClientSignature();

        // CEI: State update before external call
        task.status = TaskStatus.Completed;
        uint128 payout = task.amount;
        totalEscrowed -= payout;

        emit TaskCompleted(taskId, payout);

        // External call AFTER state update
        (bool success, ) = task.worker.call{value: payout}("");
        require(success, "payout failed");

        _applyCompletionReputation(task.worker, task.client);
    }

    function failTask(uint256 taskId, bytes32 reason) external nonReentrant {
        if (msg.sender != authorizedArbitration && msg.sender != authorizedSettlement && msg.sender != owner()) {
            revert Unauthorized();
        }

        TaskStorage storage task = _tasks[taskId];
        if (task.status != TaskStatus.Submitted && task.status != TaskStatus.Funded) {
            revert NotActionable();
        }

        // CEI: State update before external call
        task.status = TaskStatus.Failed;
        totalEscrowed -= task.amount;
        emit TaskFailed(taskId, reason);

        // External call AFTER state update
        (bool success, ) = task.client.call{value: task.amount}("");
        require(success, "refund failed");

        _applyReputation(task.worker, WORKER_FAILURE_PENALTY, REASON_TASK_FAILED);
    }

    function cancelTask(uint256 taskId) external nonReentrant {
        TaskStorage storage task = _tasks[taskId];
        if (task.client != msg.sender) revert NotClient();
        if (task.status != TaskStatus.Created && task.status != TaskStatus.Funded) {
            revert NotCancellable();
        }
        if (task.status == TaskStatus.Funded && task.worker != address(0)) {
            revert WorkerAssigned();
        }

        // CEI: State update before external call. A task that was never funded (no
        // worker, money still with the client) holds no escrow, so it must not
        // debit the accounting.
        uint128 refund = task.status == TaskStatus.Funded ? task.amount : 0;
        task.status = TaskStatus.Cancelled;
        if (refund > 0) totalEscrowed -= refund;
        emit TaskCancelled(taskId);

        // External call AFTER state update
        if (refund > 0) {
            (bool success, ) = task.client.call{value: refund}("");
            require(success, "refund failed");
        }
    }

    /**
     * @notice Client reclaims the escrow when the assigned worker missed the
     *         deadline without submitting anything.
     * @dev Without this path a funded task whose worker goes silent locks the
     *      client's ETH forever: submitWork() reverts after the deadline,
     *      completeTask() needs a Submitted task, cancelTask() refuses once a
     *      worker is assigned, and failTask() is restricted to the owner /
     *      arbitration / settlement. The window is disjoint from submitWork(),
     *      which is allowed up to and including the deadline, so a worker is
     *      never raced out of a submission.
     */
    function refundExpiredTask(uint256 taskId) external nonReentrant returns (uint128 refunded) {
        TaskStorage storage task = _tasks[taskId];
        if (task.client != msg.sender) revert NotClient();
        if (task.status != TaskStatus.Funded) revert NotActionable();
        if (block.timestamp <= task.deadline) revert DeadlineNotPassed();

        refunded = task.amount;

        // CEI: state update before the external call
        task.status = TaskStatus.Cancelled;
        totalEscrowed -= refunded;
        emit TaskCancelled(taskId);

        (bool success, ) = msg.sender.call{value: refunded}("");
        require(success, "refund failed");

        // An assigned worker who never submitted is the same failure class as an
        // arbiter-declared failure, so it carries the same penalty.
        _applyReputation(task.worker, WORKER_FAILURE_PENALTY, REASON_TASK_EXPIRED);
    }

    /**
     * @notice Worker claims the escrow once the deadline has passed and the
     *         submitted deliverable holds a passing verdict.
     * @dev The verdict gate exists so verified work gets paid. Without this path a
     *      client who simply goes quiet after a 100/100 verdict keeps the worker's
     *      money locked forever: completeTask needs the client's signature, and
     *      refundExpiredTask/failTask only ever pay the client back. The client's
     *      normal release stays first (they can approve at any time); this is the
     *      fallback, single-shot because the status moves to Completed, and it pays
     *      exactly the escrowed amount once.
     */
    function claimVerifiedTask(uint256 taskId) external nonReentrant returns (uint128 payout) {
        TaskStorage storage task = _tasks[taskId];
        if (task.worker != msg.sender) revert NotWorker();
        if (task.status != TaskStatus.Submitted) revert NotSubmitted();
        if (block.timestamp <= task.deadline) revert DeadlineNotPassed();
        _requirePassingVerdict(taskId, task);

        payout = task.amount;

        // CEI: state update before the external call
        task.status = TaskStatus.Completed;
        totalEscrowed -= payout;
        emit TaskCompleted(taskId, payout);
        emit TaskClaimedByWorker(taskId, msg.sender, payout);

        (bool success, ) = task.worker.call{value: payout}("");
        require(success, "payout failed");

        _applyCompletionReputation(task.worker, task.client);
    }

    function disputeTask(uint256 taskId) external nonReentrant {
        TaskStorage storage task = _tasks[taskId];

        if (task.status == TaskStatus.Disputed) {
            // Only authorized parties can increment dispute count on disputed tasks
            if (msg.sender != task.client && msg.sender != task.worker && msg.sender != authorizedArbitration) {
                revert NotParty();
            }
            task.disputeCount++;
            emit TaskDisputed(taskId, msg.sender);
            return;
        }

        if (task.status != TaskStatus.Submitted && task.status != TaskStatus.Funded) {
            revert NotDisputable();
        }
        if (msg.sender != task.client && msg.sender != task.worker && msg.sender != authorizedArbitration) {
            revert NotParty();
        }

        task.status = TaskStatus.Disputed;
        task.disputeCount++;
        emit TaskDisputed(taskId, msg.sender);
    }

    // ═══════════════════════════════════════════════════════════════
    // Verification verdicts
    // ═══════════════════════════════════════════════════════════════

    /// @notice Record a verifier-signed quality verdict for a submitted task.
    /// @dev Permissionless relay: the EIP-712 signature by `verifier` is the only
    ///      authority, so the client, the worker or the verifier's own service can
    ///      submit it. The digest binds chain, this contract, taskId, worker,
    ///      deliverable hash, score, nonce and timestamp, so a verdict cannot be
    ///      replayed on this task (nonce must increase) or reused on another one.
    ///      The signer must also be neither party to the task: a verifier that is
    ///      the worker or the client is judging its own work, and the verdict is
    ///      refused with VerifierIsParty.
    /// @return passed whether the score clears the current threshold
    function submitVerdict(
        uint256 taskId,
        uint16 score,
        uint256 nonce,
        uint64 issuedAt,
        bytes calldata verifierSignature
    ) external nonReentrant whenNotPaused returns (bool passed) {
        TaskStorage storage task = _tasks[taskId];
        if (task.status != TaskStatus.Submitted) revert NotSubmitted();
        if (score > MAX_SCORE) revert InvalidScore();
        // VerdictRecord.score is uint8. MAX_SCORE is 100 today, but a future change
        // to it must fail here rather than silently truncate the cast below.
        if (score > type(uint8).max) revert InvalidScore();
        if (nonce <= verdictNonce[taskId]) revert VerdictNonceUsed();
        if (issuedAt > block.timestamp + VERDICT_FUTURE_SKEW) revert VerdictNotFresh();
        if (issuedAt + VERDICT_MAX_AGE < block.timestamp) revert VerdictNotFresh();
        if (verifier == address(0)) revert NotVerifier();

        bytes32 structHash = keccak256(
            abi.encode(VERDICT_TYPEHASH, taskId, task.worker, task.metaHash, score, nonce, issuedAt)
        );
        address signer = ECDSAUpgradeable.recover(_hashTypedDataV4(structHash), verifierSignature);
        if (signer != verifier) revert InvalidVerdictSignature();
        // A verifier that is also a party to the task is not a verifier. Without
        // this, one key can submit the work and then sign the verdict that passes
        // it, which is the exact failure the verdict gate exists to prevent. Both
        // parties are known here (the client from createTask, the worker from
        // createTask and submitWork), so the refusal is enforced on chain rather
        // than left to the client to police itself.
        if (signer == task.worker || signer == task.client) revert VerifierIsParty();
        // CEI: state update before any external interaction
        uint8 snapshotThreshold = verificationThreshold;
        verdictNonce[taskId] = nonce;
        verdictEpoch[taskId] = verifierEpoch;
        _verdicts[taskId] = VerdictRecord({
            score: uint8(score),
            issuedAt: issuedAt,
            nonce: nonce,
            deliverableHash: task.metaHash,
            threshold: snapshotThreshold,
            signer: signer
        });

        // `passed` is the answer to "would this release money", so it is the pass
        // line AND the bar recorded with the verdict, exactly as the gate reads it.
        passed = score >= PASS_SCORE && score >= snapshotThreshold;
        emit VerdictSubmitted(taskId, uint8(score), nonce, passed, task.metaHash);
    }

    /// @notice Refund the client when the verifier recorded a failing verdict.
    /// @dev The mirror of completeTask, and gated the same way: money moves only on
    ///      a verdict the verifier signed. Permissionless relay is deliberate,
    ///      because the signature is the authority, exactly as in submitVerdict.
    ///      Without this a failing verdict recorded nothing but a number: failTask
    ///      is limited to the owner, arbitration and settlement, so the verifier's
    ///      own reject path reverted and the escrow kept the client's money until
    ///      someone with another role intervened.
    function rejectByVerdict(uint256 taskId) external nonReentrant returns (uint128 refunded) {
        TaskStorage storage task = _tasks[taskId];
        if (task.status != TaskStatus.Submitted) revert NotSubmitted();

        VerdictRecord storage verdict = _verdicts[taskId];
        if (verdictNonce[taskId] == 0) revert NoVerdict();
        if (verdict.deliverableHash != task.metaHash) revert NoVerdict();
        // A failing verdict is the mirror of a passing one, so it is held to the
        // same pass line: only a score the verifier would refuse to call a pass can
        // refund the client.
        // The same three checks the release path makes. A failing verdict moves the
        // client's money, so it is worth exactly as much as a passing one: it has
        // to name a signer, that signer cannot be a party to the task, and it has
        // to be the verifier that holds the office now. Without this, a legacy
        // self-judged verdict or one from a rotated-out key could force a refund.
        if (verdict.signer == address(0)) revert NoVerdict();
        if (verdict.signer != verifier) revert NoVerdict();
        if (verdictEpoch[taskId] != verifierEpoch) revert NoVerdict();
        if (verdict.signer == task.worker || verdict.signer == task.client) revert NoVerdict();
        if (verdict.score >= PASS_SCORE) revert VerdictPassed();
        if (verdict.score >= verdict.threshold) revert VerdictPassed();

        refunded = task.amount;

        // CEI: state update before the external call
        task.status = TaskStatus.Failed;
        totalEscrowed -= refunded;
        emit TaskFailed(taskId, REASON_VERDICT_REJECTED);

        (bool success, ) = task.client.call{value: refunded}("");
        require(success, "refund failed");

        _applyReputation(task.worker, WORKER_FAILURE_PENALTY, REASON_TASK_FAILED);
    }

    /// @notice The verdict currently on record for a task (all-zero when none).
    function getVerdict(uint256 taskId) external view returns (VerdictRecord memory) {
        return _verdicts[taskId];
    }

    /// @notice Whether `taskId` currently holds a verdict that allows release.
    /// @dev The single readable statement of the gate: same checks as
    ///      _requirePassingVerdict, so a client that asks this question gets the
    ///      answer completeTask and claimVerifiedTask will act on.
    function hasPassingVerdict(uint256 taskId) external view returns (bool) {
        TaskStorage storage task = _tasks[taskId];
        VerdictRecord storage verdict = _verdicts[taskId];
        return verdictNonce[taskId] != 0
            && verdict.deliverableHash == task.metaHash
            && verdict.signer != address(0)
            && verdict.signer == verifier
            && verdictEpoch[taskId] == verifierEpoch
            && verdict.signer != task.worker
            && verdict.signer != task.client
            // The pass line itself, not just the bar recorded with the verdict. A
            // proxy upgraded from a version that stored 70 has verdicts recorded at
            // threshold 70, and this is the check that keeps a 75 out of them.
            && verdict.score >= PASS_SCORE
            && verdict.score >= verdict.threshold;
    }

    // ═══════════════════════════════════════════════════════════════
    // Dispute settlement (V5.1)
    // ═══════════════════════════════════════════════════════════════

    /// @notice Settle a disputed task in one move: split the escrow by basis points,
    ///         close the task with a terminal status, and release the record.
    /// @dev The single entry point the arbiter uses. Before this, CovenantArbitration
    ///      paid the client and the worker from its own balance while the escrow kept
    ///      the funds and the task stayed Disputed forever, so the client was paid
    ///      twice, the escrow balance could never be withdrawn (completeTask,
    ///      cancelTask, refundExpiredTask and failTask all revert on Disputed), and
    ///      the dispute stakes had no way out.
    /// @param taskId the disputed task
    /// @param clientBps the client's share of the escrowed amount, 0-10000
    function settleDisputedTask(uint256 taskId, uint16 clientBps)
        external
        nonReentrant
        whenNotPaused
        returns (uint128 clientPayout, uint128 workerPayout)
    {
        if (msg.sender != authorizedArbitration && msg.sender != owner()) revert Unauthorized();
        if (clientBps > 10000) revert InvalidBps();

        TaskStorage storage task = _tasks[taskId];
        if (task.status != TaskStatus.Disputed) revert NotDisputed();
        // A party to the task can never settle it, even when the owner has pointed
        // authorizedArbitration at that party's address: it would award itself the
        // whole escrow. The check is on the task, not on the configuration, so a
        // misconfiguration cannot turn a client or a worker into a judge.
        if (msg.sender == task.client || msg.sender == task.worker) revert Unauthorized();

        uint128 amount = task.amount;
        clientPayout = uint128((uint256(amount) * clientBps) / 10000);
        workerPayout = amount - clientPayout;
        // A task with no worker cannot be paid to one: address(0) accepts value and
        // the ETH is destroyed. Send the whole escrow back to the client instead.
        if (task.worker == address(0)) {
            clientPayout = amount;
            workerPayout = 0;
        }

        // CEI: terminal state and accounting before any transfer
        task.status = TaskStatus.Settled;
        totalEscrowed -= amount;

        emit TaskSettled(taskId, clientPayout, workerPayout, clientBps);

        if (clientPayout > 0) {
            (bool clientOk, ) = task.client.call{value: clientPayout}("");
            require(clientOk, "client payout failed");
        }
        if (workerPayout > 0) {
            (bool workerOk, ) = task.worker.call{value: workerPayout}("");
            require(workerOk, "worker payout failed");
        }

        _applyDisputeReputation(task.worker, task.client, workerPayout, amount);
    }

    // ═══════════════════════════════════════════════════════════════
    // Batch operations (V5 addition)
    // ═══════════════════════════════════════════════════════════════

    function batchSettle(
        uint256[] calldata taskIds,
        uint128[] calldata amounts,
        bytes[] calldata signatures
    ) external onlyOwner nonReentrant whenNotPaused {
        if (taskIds.length != amounts.length || taskIds.length != signatures.length) {
            revert BatchLengthMismatch();
        }
        if (taskIds.length == 0) revert EmptyBatch();
        if (taskIds.length > MAX_BATCH_SIZE) revert BatchTooLarge();

        uint256 totalSettled;
        for (uint256 i = 0; i < taskIds.length; i++) {
            TaskStorage storage task = _tasks[taskIds[i]];
            if (task.status != TaskStatus.Submitted) revert NotSubmitted();
            // Same gate as completeTask: an owner batch is not a bypass.
            _requirePassingVerdict(taskIds[i], task);

            bytes32 message = keccak256(abi.encodePacked(taskIds[i], block.chainid, address(this)));
            bytes32 ethSignedHash = message.toEthSignedMessageHash();
            address signer = ethSignedHash.recover(signatures[i]);
            if (signer != task.client) revert InvalidClientSignature();

            // Validate payout does not exceed escrowed amount
            if (amounts[i] > task.amount) revert Overpayment();

            // CEI: State update before external call. The full escrowed amount leaves
            // totalEscrowed; anything not paid to the worker goes back to the client so
            // no part of a task's escrow can silently become owner-withdrawable surplus.
            uint128 taskAmount = task.amount;
            uint128 clientRefund = taskAmount - amounts[i];
            task.status = TaskStatus.Completed;
            totalEscrowed -= taskAmount;

            // External calls AFTER state update
            if (amounts[i] > 0) {
                (bool success, ) = task.worker.call{value: amounts[i]}("");
                require(success, "payout failed");
            }
            if (clientRefund > 0) {
                (bool refundOk, ) = task.client.call{value: clientRefund}("");
                require(refundOk, "refund failed");
                emit RefundIssued(task.client, clientRefund);
            }

            totalSettled += amounts[i];

            _applyCompletionReputation(task.worker, task.client);
        }

        emit BatchSettled(totalSettled, taskIds.length);
    }

    // ═══════════════════════════════════════════════════════════════
    // Emergency (V5 addition)
    // ═══════════════════════════════════════════════════════════════

    /// @notice Owner can only ever take the surplus that is not owed to a task.
    /// @dev Previously the only limit was 10% of the current balance per call, so
    ///      repeated calls drained user escrow. Now the ceiling is
    ///      balance - totalEscrowed, which is zero while tasks are outstanding.
    function emergencyWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 balance = address(this).balance;
        uint256 escrowed = totalEscrowed > balance ? balance : totalEscrowed;
        uint256 surplus = balance - escrowed;
        if (amount > surplus) revert ExcessiveWithdraw();
        if (amount > balance / 10) revert ExcessiveWithdraw();
        (bool success, ) = to.call{value: amount}("");
        require(success, "emergency withdraw failed");
        emit EmergencyWithdraw(to, amount);
    }

    // ═══════════════════════════════════════════════════════════════
    // View functions
    // ═══════════════════════════════════════════════════════════════

    function getTask(uint256 taskId) external view returns (TaskStorage memory) {
        return _tasks[taskId];
    }

    // ═══════════════════════════════════════════════════════════════
    // Internal helpers
    // ═══════════════════════════════════════════════════════════════

    /// @dev Everything a submission has to satisfy before it becomes the task's
    ///      deliverable. The strings are checked against the hashes rather than
    ///      trusted: a submitter who puts one repository in the event and another
    ///      in the attestation fails here, and so does a key that is not the one
    ///      the attestation fingerprints.
    ///      The signature is what makes the record portable. It is redundant while
    ///      msg.sender is the worker, but a verifier who reads only the log has no
    ///      msg.sender: the worker's signature over the struct is what tells that
    ///      verifier the attestation came from the worker and not from whoever
    ///      relayed the transaction.
    function _checkAttestation(
        SubmissionAttestation calldata att,
        uint256 taskId,
        string calldata repoUrl,
        string calldata path,
        bytes calldata keyMaterial,
        bytes calldata workerSignature
    ) internal view {
        if (att.version != ATTESTATION_VERSION) revert InvalidAttestation();
        if (att.taskId != taskId) revert InvalidAttestation();
        if (att.chainId != block.chainid) revert InvalidAttestation();
        if (att.escrow != address(this)) revert InvalidAttestation();
        if (att.worker != msg.sender) revert InvalidAttestation();
        if (att.commit == bytes20(0)) revert InvalidAttestation();
        if (att.artifactHash == bytes32(0)) revert InvalidAttestation();
        if (att.repoHash != keccak256(bytes(repoUrl))) revert InvalidAttestation();
        if (att.pathHash != keccak256(bytes(path))) revert InvalidAttestation();
        if (keyMaterial.length == 0) revert InvalidAttestation();
        if (att.keyFingerprint != sha256(keyMaterial)) revert InvalidAttestation();
        if (att.issuedAt > block.timestamp + ATTESTATION_FUTURE_SKEW) revert AttestationNotFresh();
        if (att.issuedAt + ATTESTATION_MAX_AGE < block.timestamp) revert AttestationNotFresh();

        address signer = ECDSAUpgradeable.recover(submissionDigest(att), workerSignature);
        if (signer != att.worker) revert InvalidAttestationSignature();
    }

    /// @dev Reverts unless the stored verdict matches the submitted deliverable and
    ///      clears the bar that was in force when the verdict was accepted (see
    ///      VerdictRecord.threshold). The live `verificationThreshold` is not read
    ///      here: it only gates verdicts submitted from now on.
    ///      `verdictNonce` is the existence marker: nonce 0 is never accepted, so a
    ///      non-zero entry means a verdict was recorded. A task whose deliverable
    ///      hash happens to be zero still gets gated.
    ///      The verdict must also come from the verifier that holds the office now,
    ///      in the epoch it was accepted in. setVerifier is the only answer to a
    ///      compromised verifier key, and a rotation that left the old key's verdicts
    ///      releasable would not be an answer at all.
    function _requirePassingVerdict(uint256 taskId, TaskStorage storage task) internal view {
        VerdictRecord storage verdict = _verdicts[taskId];
        if (verdictNonce[taskId] == 0) revert NoPassingVerdict();
        if (verdict.deliverableHash != task.metaHash) revert NoPassingVerdict();
        // A verdict that does not name its signer was written before VerdictRecord
        // carried one. It cannot be audited, so it cannot release money.
        if (verdict.signer == address(0)) revert NoPassingVerdict();
        // The verifier that signed it must still be the verifier. A rotated-out key
        // keeps no authority over money it did not release.
        if (verdict.signer != verifier) revert NoPassingVerdict();
        // And it must be the same epoch, so rotating back to a key that was replaced
        // does not revive the verdicts it issued in the meantime.
        if (verdictEpoch[taskId] != verifierEpoch) revert NoPassingVerdict();
        // Belt and braces for verdicts recorded before submitVerdict refused a
        // self-judging signer: they stay on record, and they must not pay out.
        if (verdict.signer == task.worker || verdict.signer == task.client) revert NoPassingVerdict();
        // The pass line. This is the verifier's own PASS_BAND_MIN, not a number the
        // owner can move: a 75 is above the old default of 70 and is not a pass in
        // the verifier's book, so it must not release money here either.
        if (verdict.score < PASS_SCORE) revert NoPassingVerdict();
        // Judged against the bar that was in force when this verdict was accepted.
        // The bar is PASS_SCORE today, so this only bites on a verdict recorded
        // under an older, stricter policy.
        if (verdict.score < verdict.threshold) revert NoPassingVerdict();
    }

    /// @dev Reputation bookkeeping must never be able to block a payout. The call is
    ///      deliberately low-level with no return decoding, so a refusal, an
    ///      unconfigured identity address or a non-contract address is logged and
    ///      swallowed instead of reverting the settlement.
    function _applyReputation(address agent, int16 delta, bytes32 reason) internal {
        if (agent == address(0) || identity == address(0)) return;
        (bool ok, ) = identity.call(
            abi.encodeWithSelector(ICovenantIdentity.applyReputationDelta.selector, agent, delta, reason)
        );
        if (!ok) emit ReputationUpdateSkipped(agent, delta, reason);
    }

    /// @dev Completion bonuses are skipped when the client and the worker are the
    ///      same address. Otherwise an agent could hire itself, approve its own
    ///      work and mint reputation at gas cost, with no other party involved.
    function _applyCompletionReputation(address worker, address client) internal {
        if (worker == client) return;
        _applyReputation(worker, WORKER_COMPLETION_BONUS, REASON_TASK_COMPLETED);
        _applyReputation(client, CLIENT_COMPLETION_BONUS, REASON_TASK_COMPLETED);
    }

    /// @dev Dispute deltas are linear in the worker's share of the award.
    function _applyDisputeReputation(address worker, address client, uint128 workerPayout, uint128 amount) internal {
        if (amount == 0) return;
        uint256 workerBps = (uint256(workerPayout) * 10000) / uint256(amount);

        int16 workerDelta = int16(
            -int256(WORKER_DISPUTE_PENALTY)
            + (int256(WORKER_DISPUTE_BONUS) + int256(WORKER_DISPUTE_PENALTY)) * int256(workerBps) / 10000
        );
        int16 clientDelta = int16(
            int256(CLIENT_DISPUTE_BONUS)
            - (int256(CLIENT_DISPUTE_BONUS) + int256(CLIENT_DISPUTE_PENALTY)) * int256(workerBps) / 10000
        );

        _applyReputation(worker, workerDelta, REASON_DISPUTE_SETTLED);
        _applyReputation(client, clientDelta, REASON_DISPUTE_SETTLED);
    }

    // ═══════════════════════════════════════════════════════════════
    // Admin functions
    // ═══════════════════════════════════════════════════════════════

    function setAuthorizedSettlement(address addr) external onlyOwner { if (addr == address(0)) revert InvalidAddress(); authorizedSettlement = addr; }
    function setAuthorizedArbitration(address addr) external onlyOwner { if (addr == address(0)) revert InvalidAddress(); authorizedArbitration = addr; }

    /// @notice Set the address whose EIP-712 verdict signature releases escrow.
    /// @dev Rotation advances the epoch, which withdraws the outgoing verifier's
    ///      authority over every verdict it already signed: those tasks go back to
    ///      waiting for a verdict from the new key. The cost is deliberate and
    ///      small - the task stays Submitted, submitVerdict has no deadline of its
    ///      own, and the new verifier can re-score or re-sign from the deliverable in
    ///      the attestation, so nothing is stranded; between the rotation and the
    ///      new verdict, no task can be released.
    function setVerifier(address addr) external onlyOwner {
        if (addr == address(0)) revert InvalidAddress();
        verifier = addr;
        unchecked {
            verifierEpoch++;
        }
        emit VerifierUpdated(addr);
    }

    /// @notice Stamp the stored bar with the pass line on an upgraded proxy.
    /// @dev initialize() only runs once. A proxy deployed under the old policy stores
    ///      70, and every read that reports the bar would then disagree with the gate
    ///      - which is exactly how a tool ends up telling a client a verdict passes
    ///      and the transaction then reverts. Callable by the owner and idempotent.
    ///      The upgrade path runs it in the SAME transaction as the upgrade, as the
    ///      init data of upgradeToAndCall, so there is no window in which the new
    ///      code is live with the old bar (see scripts/upgrade-escrow-pass-line.cjs).
    function migratePassLine() external onlyOwner {
        if (verificationThreshold != PASS_SCORE) {
            verificationThreshold = PASS_SCORE;
            emit VerificationThresholdUpdated(PASS_SCORE);
        }
    }

    /// @notice Kept for ABI compatibility, and it accepts only the one value that is
    ///         the policy.
    /// @dev The bar is not free policy: it is the line between "the verifier called
    ///      this a pass" and "it did not", and there is exactly one such line. The
    ///      call remains so an operator script that sets 80 succeeds and one that
    ///      tries to move it fails loudly here instead of paying for a score the
    ///      verifier never called a pass.
    function setVerificationThreshold(uint8 threshold) external onlyOwner {
        if (threshold != PASS_SCORE) revert ThresholdOutOfBand();
        verificationThreshold = PASS_SCORE;
        emit VerificationThresholdUpdated(PASS_SCORE);
    }

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    // Custom errors
    error NotActionable();
    error NotCancellable();
    error WorkerAssigned();
    error ExcessiveWithdraw();
    error ThresholdOutOfBand();
    receive() external payable {}

    function _authorizeUpgrade(address) internal override onlyOwner {}

    // Four slots were taken above (verifier, verificationThreshold, _verdicts,
    // verdictNonce), and two more below (verifierEpoch, verdictEpoch), so the gap
    // shrinks from 49 to 43.
    uint256[43] private __gap;
}
