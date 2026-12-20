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
    uint256 public constant MIN_VOTER_DEPOSIT = 0.01 ether;
    mapping(address => uint256) public deposited;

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
    }

    function applyGrant(uint256 amount) external returns (uint256) {
        if (amount == 0 || amount > treasury) revert InvalidAmount();
        grantCount++;
        grants[grantCount] = Grant({applicant: msg.sender, amount: amount, approved: false, disbursed: false, votesFor: 0, votesAgainst: 0});
        emit GrantApplied(grantCount, msg.sender, amount);
        return grantCount;
    }

    function voteGrant(uint256 grantId, bool inFavor) external {
        Grant storage g = grants[grantId];
        if (g.applicant == address(0) || g.approved) revert GrantNotActive();
        if (g.applicant == msg.sender) revert ApplicantCannotVote();
        if (deposited[msg.sender] < MIN_VOTER_DEPOSIT) revert NotEligibleVoter();
        if (grantVoters[grantId][msg.sender]) revert AlreadyVoted();
        grantVoters[grantId][msg.sender] = true;
        if (inFavor) g.votesFor++; else g.votesAgainst++;
        emit GrantVoted(grantId, msg.sender, inFavor);

        if (!g.approved && g.votesFor >= MIN_APPROVAL_VOTES && g.votesFor > g.votesAgainst) {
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

    uint256[50] private __gap;
}
