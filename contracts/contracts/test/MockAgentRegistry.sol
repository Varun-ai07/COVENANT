// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A registry that reports every address as an active agent.
/// @dev AgentCollective.launchCollectiveTask refuses a worker the registry calls
///      inactive. The tests that exercise the collective's money accounting are
///      about totalHeld, not about registration, so they point the collective at
///      this and skip the staking path in CovenantIdentity.
contract MockAgentRegistry {
    function getAgent(address agent)
        external
        pure
        returns (address, uint96, uint16, uint32, uint32, uint8, bytes32)
    {
        return (agent, 0, 0, 0, 0, 1, bytes32(0));
    }
}
