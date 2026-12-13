// SPDX-License-Identifier: BUSL-1.1
pragma solidity ^0.8.24;

interface ICovenantIdentity {
    struct AgentRecord {
        address owner;
        uint96 stake;
        uint16 reputation;
        uint32 registeredAt;
        uint32 lastActivity;
        bool active;
        bytes32 metadataRoot;
    }

    struct CapabilityRecord {
        bytes32 capabilityHash;
        uint32 expiry;
        uint128 valueLimit;
        bool revoked;
    }

    event AgentRegistered(address indexed agent, uint96 stake);
    event AgentDeactivated(address indexed agent);
    event AgentMetadataUpdated(address indexed agent, bytes32 newRoot);
    event ReputationRootUpdated(bytes32 newRoot, uint256 epoch);
    event StakeIncreased(address indexed agent, uint96 additionalStake);
    event StakeWithdrawn(address indexed agent, uint96 amount);
    event CapabilityGranted(address indexed agent, bytes32 capabilityHash, uint32 expiry);
    event CapabilityRevoked(address indexed agent, bytes32 capabilityHash);
    event ReputationAuthorityUpdated(address indexed authority);
    event ReputationUpdated(address indexed agent, uint16 previousReputation, uint16 newReputation, int16 delta, bytes32 reason);

    function register(uint96 stake, bytes32 metadataRoot) external payable;
    function deactivate() external;
    function updateMetadata(bytes32 newRoot) external;
    function increaseStake() external payable;
    function withdrawStake(uint96 amount) external;
    function updateReputationRoot(bytes32 newRoot, uint256 epoch, bytes calldata signature) external;
    function grantCapability(address agent, bytes32 capabilityHash, uint32 expiry, uint128 valueLimit) external;
    function revokeCapability(address agent, bytes32 capabilityHash) external;
    function isRegistered(address agent) external view returns (bool);
    /// @notice Only callable by `reputationAuthority`; moves one agent's score.
    function applyReputationDelta(address agent, int16 delta, bytes32 reason) external returns (uint16 newReputation);
    function reputationOf(address agent) external view returns (uint16);
    function reputationAuthority() external view returns (address);
    /// @notice Sum of every stake the contract holds; emergencyWithdraw cannot touch it.
    function totalStaked() external view returns (uint256);
    function setReputationAuthority(address authority) external;
    function getAgent(address agent) external view returns (AgentRecord memory);
    function getCapability(address agent, bytes32 capabilityHash) external view returns (CapabilityRecord memory);
    function hasCapability(address agent, bytes32 capabilityHash) external view returns (bool);
    function reputationRoot() external view returns (bytes32);
    function reputationEpoch() external view returns (uint256);
    function totalAgents() external view returns (uint256);
    function minimumStake() external view returns (uint96);
}
