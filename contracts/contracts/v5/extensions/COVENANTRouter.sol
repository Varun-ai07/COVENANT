// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import "@openzeppelin/contracts-upgradeable/access/OwnableUpgradeable.sol";
import "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";

/// @title COVENANTRouter V5 — Batched multicall for gas-efficient operations
/// @notice Pack multiple contract calls into a single transaction
contract COVENANTRouter is OwnableUpgradeable, ReentrancyGuardUpgradeable {

    struct Call {
        address target;
        bytes data;
        uint256 value;
    }

    uint256 public constant MAX_BATCH_SIZE = 10;

    error CallFailed();
    error RegistrationFailed();
    error WrongTotalValue();
    error BatchTooLarge();

    /// @custom:oz-upgrades-unsafe-allow constructor
    constructor() {
        // The implementation contract must never be initializable: an attacker who
        // initializes it directly can take ownership of the logic contract.
        _disableInitializers();
    }

    function initialize() public initializer {
        __Ownable_init();
        __ReentrancyGuard_init();
    }

    function multicall(Call[] calldata calls) external payable nonReentrant returns (bytes[] memory results) {
        if (calls.length > MAX_BATCH_SIZE) revert BatchTooLarge();

        uint256 totalValue;
        for (uint256 i = 0; i < calls.length; i++) {
            totalValue += calls[i].value;
        }
        if (msg.value != totalValue) revert WrongTotalValue();

        results = new bytes[](calls.length);
        for (uint256 i = 0; i < calls.length; i++) {
            (bool success, bytes memory result) = calls[i].target.call{value: calls[i].value}(calls[i].data);
            if (!success) revert CallFailed();
            results[i] = result;
        }
    }

    /// @notice Register the caller (if needed) and fund a task in one transaction.
    /// @dev The encodings were the V1 ones (register(string,string[]) and
    ///      createTask(address,uint256,uint256,string)), so against the V5
    ///      contracts the register call hit no function and the create call
    ///      reverted every time. These match CovenantIdentity.register(uint96,bytes32)
    ///      and CovenantEscrow.createTask(address,uint128,uint32,bytes32).
    function registerAndCreateTask(
        address agentRegistry,
        address taskEscrow,
        uint96 stake,
        bytes32 metadataRoot,
        address worker,
        uint128 payment,
        uint32 deadline,
        bytes32 metaHash
    ) external payable nonReentrant returns (uint256 taskId) {
        if (msg.value < uint256(payment) + (stake > 0 ? uint256(stake) : 0)) revert WrongTotalValue();

        if (stake > 0) {
            bytes memory regData = abi.encodeWithSignature("register(uint96,bytes32)", stake, metadataRoot);
            (bool regSuccess, ) = agentRegistry.call{value: stake}(regData);
            // Ignore failure if already registered
            if (!regSuccess) {
                // The stake was not taken, so it must not be forwarded to the task.
                revert RegistrationFailed();
            }
        }

        bytes memory taskData = abi.encodeWithSignature(
            "createTask(address,uint128,uint32,bytes32)",
            worker, payment, deadline, metaHash
        );
        (bool taskSuccess, bytes memory taskResult) = taskEscrow.call{value: payment}(taskData);
        require(taskSuccess, "task creation failed");
        taskId = abi.decode(taskResult, (uint256));

        // Return anything the caller sent beyond the stake and the payment.
        uint256 spent = uint256(payment) + (stake > 0 ? uint256(stake) : 0);
        if (msg.value > spent) {
            (bool ok, ) = msg.sender.call{value: msg.value - spent}("");
            require(ok, "refund failed");
        }
    }
}
