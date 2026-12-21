// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/proxy/utils/UUPSUpgradeable.sol";

/// @title GrantProgram V5 — DAO-funded grants for agent development
contract GrantProgram is OwnableUpgradeable, ReentrancyGuardUpgradeable, UUPSUpgradeable {
    struct Grant {
        address applicant;
        uint256 amount;
        bool approved;
        bool disbursed;
        uint256 votesFor;
        uint256 votesAgainst;
        /// @dev Appended: deposited voting power when the grant was filed, so a
        ///      late deposit cannot be used to pass an old grant.
        uint256 votingPowerSnapshot;
        uint256 treasurySnapshot;
        /// @dev Appended: when the grant was filed, and how many distinct addresses
        ///      have voted for it. Both are needed for the rules below.
        uint64 filedAt;
        uint32 approvals;
    }

    mapping(uint256 => Grant) public grants;
    mapping(uint256 => mapping(address => bool)) public grantVoters;
    uint256 public grantCount;
    uint256 public treasury;
    uint256 public votingPeriod;
    uint256 public constant MIN_APPROVAL_VOTES = 3;
    /// @notice Smallest deposit that makes an address eligible to vote.
    /// @dev Without it three fresh addresses could approve a grant for the whole
    ///      treasury for the price of gas, and the applicant could be one of them.
    mapping(address => uint256) public deposited;
    uint256 public totalDeposited;
    /// @notice When an address last deposited. A voter's deposit has to predate the
    ///         grant it votes on, or the deposit is a vote bought after the fact.
    mapping(address => uint64) public depositedAt;

    event GrantApplied(uint256 indexed grantId, address indexed applicant, uint256 amount);
    event GrantVoted(uint256 indexed grantId, address indexed voter, bool inFavor);
    event GrantDisbursed(uint256 indexed grantId, address indexed applicant, uint256 amount);
    event GrantApproved(uint256 indexed grantId, uint256 votesFor, uint256 votesAgainst);

    error InsufficientTreasury();
    error GrantNotActive();
    error AlreadyVoted();
    error NotApproved();
    error InvalidVotingPeriod();
    error AlreadyDisbursed();
    error InvalidAmount();
    error InvalidAddress();
    error ExcessiveWithdraw();
    error NotEligibleVoter();
    error ApplicantCannotVote();
    error DepositAfterFiling();
    error GrantVotingClosed();
    error GrantFiledBeforeUpgrade();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize() public initializer { __Ownable_init(); __ReentrancyGuard_init(); __UUPSUpgradeable_init(); votingPeriod = 7 days; }

    function deposit() external payable {
        treasury += msg.value;
        deposited[msg.sender] += msg.value;
        depositedAt[msg.sender] = uint64(block.timestamp);
        totalDeposited += msg.value;
    }

    function applyGrant(uint256 amount) external returns (uint256) {
        if (amount == 0 || amount > treasury) revert InvalidAmount();
        grantCount++;
        grants[grantCount] = Grant({
            applicant: msg.sender,
            amount: amount,
            approved: false,
            disbursed: false,
            votesFor: 0,
            votesAgainst: 0,
            votingPowerSnapshot: totalDeposited,
            treasurySnapshot: treasury,
            filedAt: uint64(block.timestamp),
            approvals: 0
        });
        emit GrantApplied(grantCount, msg.sender, amount);
        return grantCount;
    }

    function voteGrant(uint256 grantId, bool inFavor) external {
        Grant storage g = grants[grantId];
        if (g.applicant == address(0) || g.approved) revert GrantNotActive();
        if (g.applicant == msg.sender) revert ApplicantCannotVote();
        if (grantVoters[grantId][msg.sender]) revert AlreadyVoted();
        // A vote is only worth what the voter had at stake when the grant was
        // filed. Without the filing check, an applicant could file a grant for the
        // whole treasury and then deposit half of it from a second address to
        // approve their own grant - the snapshot was only the denominator, so a
        // late deposit cleared the bar it was supposed to sit under.
        // A grant filed before this version has no filedAt, so it has no voting
        // window and no snapshot to judge it by. Refuse it by name rather than as a
        // closed window: it has to be re-filed, and nothing else can fix that.
        if (g.filedAt == 0) revert GrantFiledBeforeUpgrade();
        if (block.timestamp > uint256(g.filedAt) + votingPeriod) revert GrantVotingClosed();
        if (depositedAt[msg.sender] >= g.filedAt) revert DepositAfterFiling();

        // One wei deposited, one vote. Approval needs a majority of the voting
        // power that existed when the grant was filed.
        uint256 weight = deposited[msg.sender];
        if (weight == 0) revert NotEligibleVoter();
        grantVoters[grantId][msg.sender] = true;
        if (inFavor) g.votesFor += weight; else g.votesAgainst += weight;
        if (inFavor) g.approvals += 1;
        emit GrantVoted(grantId, msg.sender, inFavor);

        if (!g.approved && g.votingPowerSnapshot > 0 &&
            g.votesFor * 2 >= g.votingPowerSnapshot && g.votesFor > g.votesAgainst &&
            g.approvals >= MIN_APPROVAL_VOTES) {
            g.approved = true;
            emit GrantApproved(grantId, g.votesFor, g.votesAgainst);
        }
    }

    function disburseGrant(uint256 grantId) external onlyOwner nonReentrant {
        Grant storage g = grants[grantId];
        if (!g.approved || g.disbursed) revert AlreadyDisbursed();
        if (treasury < g.amount) revert InsufficientTreasury();

        g.disbursed = true;
        treasury -= g.amount;

        (bool s, ) = g.applicant.call{value: g.amount}("");
        require(s, "transfer failed");

        emit GrantDisbursed(grantId, g.applicant, g.amount);
    }

    function setVotingPeriod(uint256 _period) external onlyOwner {
        if (_period < 1 days || _period > 30 days) revert InvalidVotingPeriod();
        votingPeriod = _period;
    }

    /// @notice Owner can only take the surplus that is not owed to the treasury.
    /// @dev Same rule as the core contracts: the ceiling is balance - treasury, so
    ///      a 10%-per-call sequence cannot eat donations that grants still owe.
    function emergencyWithdraw(address to, uint256 amount) external onlyOwner nonReentrant {
        if (to == address(0)) revert InvalidAddress();
        uint256 balance = address(this).balance;
        uint256 held = treasury > balance ? balance : treasury;
        uint256 surplus = balance - held;
        if (amount > surplus) revert ExcessiveWithdraw();
        if (amount > balance / 10) revert ExcessiveWithdraw();
        (bool s, ) = to.call{value: amount}("");
        require(s, "withdraw failed");
    }
    receive() external payable {}

    function _authorizeUpgrade(address) internal override onlyOwner {}

    // Two slots were taken above (totalDeposited, depositedAt), so the gap shrinks
    // from 50 to 48.
    uint256[48] private __gap;
}
