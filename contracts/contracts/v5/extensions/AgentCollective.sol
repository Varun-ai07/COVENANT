// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/PausableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

/// @title AgentCollective V5 — Pool resources for expensive tasks
/// @notice Multiple agents contribute ETH to fund tasks none could afford alone
contract AgentCollective is OwnableUpgradeable, ReentrancyGuardUpgradeable, PausableUpgradeable, UUPSUpgradeable {

    struct Collective {
        address creator;
        uint256 minContribution;
        uint256 maxMembers;
        address[] members;
        mapping(address => uint256) contributions;
        uint256 totalFund;
        address selectedWorker;
        uint256 taskId;
        bool launched;
        /// @dev Appended: each member's share of the launched payment. The rest of
        ///      their contribution stays refundable, including while the task is open.
        mapping(address => uint256) committed;
        /// @dev Appended: the payment committed at launch, used to split a reclaim.
        uint256 payment;
        /// @dev Appended: whether an expired task's refund has been distributed.
        bool reclaimed;
    }

    mapping(uint256 => Collective) private _collectives;
    uint256 public collectiveCounter;

    address public taskEscrow;
    address public agentRegistry;
    /// @notice Every member contribution this contract still holds for a collective.
    /// @dev Appended and carved out of the storage gap; see emergencyWithdraw.
    uint256 public totalHeld;

    event CollectiveCreated(uint256 indexed collectiveId, address indexed creator, uint256 minContribution, uint256 maxMembers);
    event MemberJoined(uint256 indexed collectiveId, address indexed member, uint256 contribution);
    event TaskLaunched(uint256 indexed collectiveId, address indexed worker, uint256 taskId, uint256 payment);
    event EmergencyWithdraw(address indexed to, uint256 amount);
    event MemberRefunded(uint256 indexed collectiveId, address indexed member, uint256 amount);

    error InvalidContribution();
    error NotEnoughFunds();
    error TaskAlreadyLaunched();
    error NotCollectiveMember(address member);
    error AgentNotActive(address agent);
    error WorkerHasNoReputation();
    error InvalidTaskId(uint256 taskId);
    error MaxMembersReached();
    error NotCreator();
    error NotLaunched();
    error NothingToRefund();
    error AlreadyReclaimed();
    error ReclaimFailed();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize(address _taskEscrow, address _agentRegistry) public initializer {
        __Ownable_init();
        __ReentrancyGuard_init();
        __Pausable_init();
        __UUPSUpgradeable_init();
        taskEscrow = _taskEscrow;
        agentRegistry = _agentRegistry;
    }

    function createCollective(uint256 minContribution, uint256 maxMembers) external returns (uint256) {
        collectiveCounter++;

        Collective storage c = _collectives[collectiveCounter];
        c.creator = msg.sender;
        c.minContribution = minContribution;
        c.maxMembers = maxMembers;
        c.launched = false;
        emit CollectiveCreated(collectiveCounter, msg.sender, minContribution, maxMembers);
        return collectiveCounter;
    }

    function joinCollective(uint256 collectiveId) external payable nonReentrant {
        Collective storage c = _collectives[collectiveId];
        if (msg.value < c.minContribution) revert InvalidContribution();
        if (c.members.length >= c.maxMembers) revert MaxMembersReached();

        // Add member
        c.members.push(msg.sender);
        c.contributions[msg.sender] += msg.value;
        c.totalFund += msg.value;
        totalHeld += msg.value;

        emit MemberJoined(collectiveId, msg.sender, msg.value);
    }

    function launchCollectiveTask(
        uint256 collectiveId,
        address worker,
        uint256 payment,
        uint256 deadline,
        bytes32 descriptionHash
    ) external nonReentrant {
        Collective storage c = _collectives[collectiveId];
        if (c.launched) revert TaskAlreadyLaunched();
        // Only the creator launches. A member-only check let any single member
        // commit the whole pot to a worker of their choosing, with no vote and no
        // way for the others to recover: the collective becomes the task's client,
        // which can never cancel or refund it, so the money left with the launcher.
        if (msg.sender != c.creator) revert NotCreator();

        // Verify worker is active
        bytes memory data = abi.encodeWithSignature("getAgent(address)", worker);
        (bool success, bytes memory result) = agentRegistry.staticcall(data);
        require(success, "failed to read agent");
        (, , , , , uint8 isActive, ) = abi.decode(result, (address, uint96, uint16, uint32, uint32, uint8, bytes32));
        if (isActive != 1) revert AgentNotActive(worker);

        if (c.totalFund < payment) revert NotEnoughFunds();

        // CEI: State update before external call
        c.launched = true;
        c.selectedWorker = worker;
        c.payment = payment;
        totalHeld -= payment;

        // Split the payment across the members in proportion to what they put in.
        // Everything above a member's share stays theirs to withdraw.
        uint256 assigned;
        for (uint256 i = 0; i < c.members.length; i++) {
            uint256 share = (c.contributions[c.members[i]] * payment) / c.totalFund;
            c.committed[c.members[i]] = share;
            assigned += share;
        }
        // Rounding dust belongs to the first member rather than to nobody.
        if (assigned < payment && c.members.length > 0) {
            c.committed[c.members[0]] += payment - assigned;
        }

        // Create task via escrow
        bytes memory taskData = abi.encodeWithSignature(
            "createTask(address,uint128,uint32,bytes32)",
            worker, uint128(payment), uint32(deadline), descriptionHash
        );
        (bool taskSuccess, bytes memory taskResult) = taskEscrow.call{value: payment}(taskData);
        require(taskSuccess, "failed to create task");
        // The id is what reclaimExpiredTask needs later; it used to be emitted as 0.
        if (taskResult.length >= 32) c.taskId = abi.decode(taskResult, (uint256));

        emit TaskLaunched(collectiveId, worker, c.taskId, payment);
    }

    /// @notice Take back every contribution that the collective has not committed.
    /// @dev Works before a launch (all of it) and after one (whatever the member's
    ///      share of the payment did not consume), including while the task is still
    ///      open. Without this a member who did not launch could never recover the
    ///      part of their money the launcher did not spend.
    function refundMember(uint256 collectiveId) external nonReentrant {
        Collective storage c = _collectives[collectiveId];
        uint256 contributed = c.contributions[msg.sender];
        uint256 committed = c.committed[msg.sender];
        if (contributed <= committed) revert NothingToRefund();

        uint256 refundable = contributed - committed;
        c.contributions[msg.sender] = committed;
        totalHeld -= refundable;

        (bool ok, ) = msg.sender.call{value: refundable}("");
        require(ok, "refund failed");
        emit MemberRefunded(collectiveId, msg.sender, refundable);
    }

    /// @notice What a member can take out right now, and why.
    /// @dev `refundMember` is the only member-side exit, and it pays
    ///      contributions - committed. Exposing the three numbers lets a tool show a
    ///      member their own money instead of deriving it from events: after a
    ///      reclaim, committed is zero and the whole contribution is refundable;
    ///      after the task paid the worker, committed is what is gone for good.
    function refundableOf(uint256 collectiveId, address member)
        external
        view
        returns (uint256 contributed, uint256 committed, uint256 refundable)
    {
        Collective storage c = _collectives[collectiveId];
        contributed = c.contributions[member];
        committed = c.committed[member];
        refundable = contributed > committed ? contributed - committed : 0;
    }

    /// @notice Reclaim a launched task whose deadline passed with no submission and
    ///         hand every member their committed share back.
    /// @dev The collective is the escrow task's client, so only this contract can
    ///      call refundExpiredTask; without this path a task that silently expires
    ///      keeps the members' money in the escrow forever.
    function reclaimExpiredTask(uint256 collectiveId) external nonReentrant {
        Collective storage c = _collectives[collectiveId];
        if (!c.launched) revert NotLaunched();
        if (c.reclaimed) revert AlreadyReclaimed();

        uint256 before = address(this).balance;
        bytes memory data = abi.encodeWithSignature("refundExpiredTask(uint256)", c.taskId);
        (bool ok, ) = taskEscrow.call(data);
        if (!ok) revert ReclaimFailed();
        uint256 returned = address(this).balance - before;

        c.reclaimed = true;
        if (returned == 0 || c.payment == 0) return;

        // The escrow sent the members' money back, so this contract is holding it
        // for them again. Without this credit every wei a reclaim returned counted
        // as surplus: launchCollectiveTask debits totalHeld when it funds the task,
        // and nothing added it back, so emergencyWithdraw saw balance - totalHeld as
        // owner surplus and could take members' money out of the contract.
        totalHeld += returned;

        uint256 distributed;
        for (uint256 i = 0; i < c.members.length; i++) {
            address m = c.members[i];
            uint256 share = (returned * c.committed[m]) / c.payment;
            // Only the locked share is released. `contributions` was never reduced
            // at launch, so crediting the share back to it would double-count the
            // member's money: they could then refund more than the contract holds.
            // If the escrow returned less than was committed, the member loses the
            // difference, and only the difference.
            if (c.committed[m] > share) c.contributions[m] -= (c.committed[m] - share);
            c.committed[m] = 0;
            distributed += share;
        }
        // Rounding dust belongs to the first member rather than to nobody.
        if (distributed < returned && c.members.length > 0) {
            c.contributions[c.members[0]] += returned - distributed;
        }
    }

    /// @notice Owner can only take the surplus that no collective still holds.
    /// @dev `totalHeld` is the whole brake: joinCollective and reclaimExpiredTask add
    ///      to it, launchCollectiveTask and refundMember take from it. A path that
    ///      moves member money without moving this counter turns that money into
    ///      withdrawable surplus.
    function emergencyWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidContribution();
        uint256 balance = address(this).balance;
        uint256 held = totalHeld > balance ? balance : totalHeld;
        uint256 surplus = balance - held;
        if (amount > surplus) revert NotEnoughFunds();
        if (amount > balance / 10) revert NotEnoughFunds();
        (bool success, ) = to.call{value: amount}("");
        require(success, "withdraw failed");
        emit EmergencyWithdraw(to, amount);
    }

    function getCollective(uint256 collectiveId) external view returns (uint256 memberCount, uint256 totalFund, bool launched) {
        Collective storage c = _collectives[collectiveId];
        return (c.members.length, c.totalFund, c.launched);
    }

    /// @dev The escrow refunds an expired task to its client, which is this
    ///      contract. Without a receive hook that transfer fails and the money
    ///      stays locked in the escrow.
    receive() external payable {}

    function _authorizeUpgrade(address) internal override onlyOwner {}

    function pause() external onlyOwner { _pause(); }
    function unpause() external onlyOwner { _unpause(); }

    // One slot was taken above (totalHeld), so the gap shrinks from 50 to 49.
    uint256[49] private __gap;
}
