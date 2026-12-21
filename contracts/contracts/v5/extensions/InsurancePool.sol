// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

/// @title InsurancePool V5 — Insurance pool with premiums, claims, and governance
contract InsurancePool is OwnableUpgradeable, ReentrancyGuardUpgradeable, UUPSUpgradeable {
    struct MemberInfo {
        bool isMember;
        uint256 totalPremiumsPaid;
        uint256 totalClaimsReceived;
    }

    struct Claim {
        address claimant;
        uint256 taskId;
        uint256 amountRequested;
        bool approved;
        bool paid;
        uint256 votesFor;
        uint256 votesAgainst;
    }

    mapping(address => MemberInfo) public members;
    uint256 public memberCount;
    mapping(uint256 => Claim) public claims;
    mapping(uint256 => mapping(address => bool)) public claimVoters;
    uint256 public claimCount;
    uint256 public poolBalance;
    uint256 public totalContributions;

    uint256 public constant MIN_JOIN_AMOUNT = 0.01 ether;
    uint256 public constant CLAIM_COVERAGE_PERCENT = 50;

    event MemberJoined(address indexed agent, uint256 amount);
    event PremiumPaid(address indexed agent, uint256 taskId, uint256 amount);
    event ClaimFiled(uint256 indexed claimId, address indexed claimant, uint256 amount);
    event ClaimPaid(uint256 indexed claimId, address indexed claimant, uint256 amount);
    event ClaimApproved(uint256 indexed claimId);

    error NotMember();
    error InsufficientPool();
    error ClaimAlreadyPaid();
    error ClaimAlreadyApproved();
    error InvalidAmount();
    error AlreadyVoted();
    error AlreadyMember();
    error InvalidAddress();
    error ExcessiveWithdraw();

    modifier onlyMember() {
        if (!members[msg.sender].isMember) revert NotMember();
        _;
    }

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize() public initializer { __Ownable_init(); __ReentrancyGuard_init(); __UUPSUpgradeable_init(); }

    function joinPool() external payable nonReentrant {
        if (msg.value < MIN_JOIN_AMOUNT) revert InvalidAmount();
        if (members[msg.sender].isMember) revert AlreadyMember();
        members[msg.sender] = MemberInfo({isMember: true, totalPremiumsPaid: msg.value, totalClaimsReceived: 0});
        memberCount++;
        poolBalance += msg.value;
        totalContributions += msg.value;
        emit MemberJoined(msg.sender, msg.value);
    }

    /// @notice File a claim. The amount is capped at the pool balance, so one
    ///         approved claim can never take the whole pool in one payment.
    /// @dev The cap is mechanical, not a coverage policy: what a claim is actually
    ///      worth - a multiple of premiums, a share of the pool, or the task's own
    ///      amount - is a decision the pool has not made yet. What it does fix is
    ///      that CLAIM_COVERAGE_PERCENT (50) reads as a coverage limit while the
    ///      claimant chose the number it applies to, and an unbounded number let a
    ///      single claim pay out everything.
    function fileClaim(uint256 taskId, uint256 amount) external {
        if (!members[msg.sender].isMember) revert NotMember();
        if (amount == 0) revert InvalidAmount();
        // Per member and cumulative, not per claim: a per-claim cap of the pool let
        // one member file the pool's balance twice, have both approved, and draw the
        // whole pool in two payments. What a member can draw is bounded by what the
        // pool holds, counting everything they have already been paid.
        if (amount > poolBalance) revert InvalidAmount();
        if (members[msg.sender].totalClaimsReceived + amount > poolBalance) revert InvalidAmount();
        claimCount++;
        claims[claimCount] = Claim({claimant: msg.sender, taskId: taskId, amountRequested: amount, approved: false, paid: false, votesFor: 0, votesAgainst: 0});
    }

    /// @notice Removed: voteOnClaim recorded votes that approveClaim never read, so
    ///         it presented a governance step that decided nothing. Wiring it instead
    ///         would mean inventing a quorum and a weight the pool has not chosen.
    ///         The Claim struct keeps its vote counters for the records of claims
    ///         filed before the removal; nothing increments them now.

    function approveClaim(uint256 claimId) external onlyOwner {
        Claim storage c = claims[claimId];
        if (c.claimant == address(0)) revert InvalidAmount();
        if (c.approved) revert ClaimAlreadyApproved();
        if (c.paid) revert ClaimAlreadyPaid();
        c.approved = true;
        emit ClaimApproved(claimId);
    }

    function payClaim(uint256 claimId) external onlyOwner nonReentrant {
        Claim storage c = claims[claimId];
        if (!c.approved || c.paid) revert ClaimAlreadyPaid();
        uint256 payout = (c.amountRequested * CLAIM_COVERAGE_PERCENT) / 100;
        if (poolBalance < payout) revert InsufficientPool();
        // The cap that actually holds: a member's total draw, counting everything
        // already paid to them, cannot exceed what the pool holds. The check in
        // fileClaim cannot do this on its own, because totalClaimsReceived only
        // moves here - two claims filed before either is paid both see zero, and
        // without this line both are paid and the member takes the whole pool.
        if (members[c.claimant].totalClaimsReceived + payout > poolBalance) revert InsufficientPool();

        c.paid = true;
        poolBalance -= payout;
        members[c.claimant].totalClaimsReceived += payout;

        (bool s, ) = c.claimant.call{value: payout}("");
        require(s, "transfer failed");

        emit ClaimPaid(claimId, c.claimant, payout);
    }

    function withdraw() external onlyMember nonReentrant {
        MemberInfo storage member = members[msg.sender];
        if (totalContributions == 0) revert InsufficientPool();

        // Proportional withdrawal: member gets their contribution share of the pool
        uint256 amount = (poolBalance * member.totalPremiumsPaid) / totalContributions;
        if (amount == 0) revert InsufficientPool();

        // Update state before external call (CEI)
        poolBalance -= amount;
        totalContributions -= member.totalPremiumsPaid;
        member.totalPremiumsPaid = 0;
        member.isMember = false;
        memberCount--;

        (bool s, ) = msg.sender.call{value: amount}("");
        require(s, "transfer failed");
    }

    function getPoolBalance() external view returns (uint256) { return poolBalance; }

    /// @notice Owner can only take the surplus that is not owed to the pool.
    /// @dev The old rule was 10% of the balance per call, so repeated calls could
    ///      take members' premiums while `poolBalance` still promised them out,
    ///      after which payClaim and the last member's withdraw reverted.
    function emergencyWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 balance = address(this).balance;
        uint256 held = poolBalance > balance ? balance : poolBalance;
        uint256 surplus = balance - held;
        if (amount > surplus) revert ExcessiveWithdraw();
        if (amount > balance / 10) revert ExcessiveWithdraw();
        (bool s, ) = to.call{value: amount}("");
        require(s, "withdraw failed");
    }
    receive() external payable {}

    function _authorizeUpgrade(address) internal override onlyOwner {}

    uint256[50] private __gap;
}
