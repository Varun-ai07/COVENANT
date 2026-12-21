// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/PausableUpgradeable.sol";
import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

/// @title MultiTokenEscrow V5 — ERC-20 token payment escrow
/// @notice Supports USDC, DAI, USDT and any ERC-20 token
contract MultiTokenEscrow is OwnableUpgradeable, ReentrancyGuardUpgradeable, PausableUpgradeable, UUPSUpgradeable {
    using SafeERC20 for IERC20;

    struct TokenTask {
        address client;
        address worker;
        uint256 amount;
        uint256 deadline;
        uint8 status; // 0=None, 1=Created, 2=Funded, 3=Submitted, 4=Completed, 5=Failed
        address token;
    }

    mapping(uint256 => TokenTask) private _tasks;
    mapping(address => bool) public acceptedTokens;
    mapping(address => uint256) public tokenFees;
    uint256 public taskCount;
    uint256 public constant PROTOCOL_FEE_BPS = 100; // 1%
    address public feeRecipient;
    /// @notice Tokens this contract holds for open tasks, per token.
    /// @dev Appended; there is no storage gap on this contract because it does not
    ///      inherit UUPSUpgradeable. See emergencyWithdraw.
    mapping(address => uint256) public totalHeld;

    event TaskCreated(uint256 indexed taskId, address indexed client, address token);
    event TaskCompleted(uint256 indexed taskId, uint256 amount);
    event TokenAccepted(address token, bool accepted);
    /// @notice The client reclaimed an expired task's tokens.
    event TaskRefunded(uint256 indexed taskId, address indexed client, uint256 amount);
    event EmergencyWithdraw(address indexed to, uint256 amount);

    error TokenNotAccepted();
    error InsufficientAllowance();
    error NotClient();
    error NotWorker();
    error TaskNotSubmitted();
    error InvalidTask();
    error ExcessiveWithdraw();
    error DeadlinePast();
    error DeadlineNotPassed();
    error NotSubmitted();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize(address _feeRecipient) public initializer {
        __Ownable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __UUPSUpgradeable_init();
        feeRecipient = _feeRecipient;
    }

    function createTaskERC20(
        address worker,
        address token,
        uint256 amount,
        uint256 deadline
    ) external nonReentrant whenNotPaused returns (uint256) {
        if (!acceptedTokens[token]) revert TokenNotAccepted();

        taskCount++;
        _tasks[taskCount] = TokenTask({
            client: msg.sender,
            worker: worker,
            amount: amount,
            deadline: deadline,
            status: 2, // Funded
            token: token
        });

        // Transfer tokens from client
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        totalHeld[token] += amount;

        emit TaskCreated(taskCount, msg.sender, token);
        return taskCount;
    }

    /// @notice The worker marks a funded task as submitted.
    /// @dev Without this the contract had no way to reach status 3, so verifyTask
    ///      could never run and a funded task could never be paid or refunded.
    function submitWork(uint256 taskId) external nonReentrant whenNotPaused {
        TokenTask storage task = _tasks[taskId];
        if (task.worker != msg.sender) revert NotWorker();
        if (task.status != 2) revert NotSubmitted();
        if (block.timestamp > task.deadline) revert DeadlinePast();
        task.status = 3; // Submitted
    }

    /// @notice The client decides the outcome of a submitted task.
    /// @dev This was callable by anyone, so a stranger could force a payout to the
    ///      worker or a refund to the client on someone else's task.
    function verifyTask(uint256 taskId, bool success) external nonReentrant {
        TokenTask storage task = _tasks[taskId];
        if (task.client != msg.sender) revert NotClient();
        if (task.status != 3) revert TaskNotSubmitted();

        if (success) {
            task.status = 4; // Completed
            uint256 fee = (task.amount * PROTOCOL_FEE_BPS) / 10000;
            uint256 workerPayment = task.amount - fee;

            totalHeld[task.token] -= task.amount;
            IERC20(task.token).safeTransfer(task.worker, workerPayment);
            if (fee > 0) IERC20(task.token).safeTransfer(feeRecipient, fee);

            emit TaskCompleted(taskId, workerPayment);
        } else {
            task.status = 5; // Failed
            totalHeld[task.token] -= task.amount;
            IERC20(task.token).safeTransfer(task.client, task.amount);
        }
    }

    /// @notice Client reclaims the escrowed tokens when the assigned worker never
    ///         submitted and the deadline has passed.
    /// @dev Without this the tokens were locked for good. verifyTask needs status 3
    ///      and only submitWork sets it, so a worker who walks away leaves the money
    ///      with no exit at all: the client cannot refund it, and the owner cannot
    ///      emergencyWithdraw it because it sits inside totalHeld and is not surplus.
    ///      The deadline window is disjoint from submitWork, which is allowed up to
    ///      and including the deadline, so a worker is never raced out of a
    ///      submission. A submitted task is not refundable here: its money is
    ///      decided by verifyTask, in one direction or the other.
    function refundExpiredTask(uint256 taskId) external nonReentrant returns (uint256 refunded) {
        TokenTask storage task = _tasks[taskId];
        if (task.client != msg.sender) revert NotClient();
        if (task.status != 2) revert InvalidTask();
        if (block.timestamp <= task.deadline) revert DeadlineNotPassed();

        refunded = task.amount;

        // CEI: state and accounting before the token transfer
        task.status = 5; // Failed
        totalHeld[task.token] -= refunded;
        emit TaskRefunded(taskId, task.client, refunded);

        IERC20(task.token).safeTransfer(task.client, refunded);
    }

    function setAcceptedToken(address token, bool accepted) external onlyOwner {
        acceptedTokens[token] = accepted;
        emit TokenAccepted(token, accepted);
    }

    /// @notice Owner can only take tokens that no open task still holds.
    /// @dev This was uncapped: one call could take every accepted token's balance.
    function emergencyWithdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        uint256 balance = IERC20(token).balanceOf(address(this));
        uint256 held = totalHeld[token] > balance ? balance : totalHeld[token];
        uint256 surplus = balance - held;
        if (amount > surplus) revert ExcessiveWithdraw();
        IERC20(token).safeTransfer(owner(), amount);
        emit EmergencyWithdraw(owner(), amount);
    }

    /// @dev This contract declared _authorizeUpgrade and a gap but never inherited
    ///      UUPSUpgradeable, so it could not be deployed behind a proxy at all.
    function _authorizeUpgrade(address) internal override onlyOwner {}

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    uint256[49] private __gap;
}
