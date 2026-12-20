const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { submitVerdict } = require("./helpers/verdict.cjs");
const { attestationArgs, hashStruct } = require("./helpers/attestation.cjs");

/**
 * Security regression tests for CovenantEscrow.
 *
 * Finding: a Funded task whose worker never submits could not be cancelled or
 * refunded by anyone except the owner/arbiter, so the client's ETH was locked
 * forever. refundExpiredTask() closes that path without opening a race with
 * submitWork().
 */
describe("CovenantEscrow — deadline refund path", function () {
  let escrow, owner, client, worker, stranger, verifier;

  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.01");

  async function deploy() {
    [owner, client, worker, stranger, verifier] = await ethers.getSigners();
    const Factory = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Factory, [ethers.ZeroAddress === "0x" ? owner.address : owner.address], { kind: "uups" });
    await escrow.waitForDeployment();
  }

  // helper: create a funded task with an explicit deadline
  async function fundedTask(deadlineOffsetSeconds) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    const deadline = now + deadlineOffsetSeconds;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    return { taskId: 1n, deadline };
  }

  async function mineTo(timestamp) {
    const current = (await ethers.provider.getBlock("latest")).timestamp;
    if (timestamp > current) {
      await ethers.provider.send("evm_increaseTime", [timestamp - current + 1]);
      await ethers.provider.send("evm_mine", []);
    }
  }

  beforeEach(deploy);

  it("pays out normally when the worker submits and the client signs", async function () {
    const { taskId } = await fundedTask(2 * HOUR + 120);
    await escrow.setVerifier(verifier.address);
    const deliverable = ethers.keccak256(ethers.toUtf8Bytes("work"));
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    // A release now also needs a passing verifier verdict for this deliverable.
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address,  score: 85 });

    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint256", "address"],
      [taskId, (await ethers.provider.getNetwork()).chainId, await escrow.getAddress()]
    );
    const sig = await client.signMessage(ethers.getBytes(message));
    await expect(escrow.connect(stranger).completeTask(taskId, sig))
      .to.emit(escrow, "TaskCompleted");
    expect((await escrow.getTask(taskId)).status).to.equal(5n); // Completed
  });

  it("client can reclaim the escrow after the deadline when the worker never submits", async function () {
    const { taskId, deadline } = await fundedTask(HOUR + 120);
    await mineTo(deadline + 1);

    const before = await ethers.provider.getBalance(client.address);
    const tx = await escrow.connect(client).refundExpiredTask(taskId);
    const receipt = await tx.wait();
    const gas = receipt.gasUsed * receipt.gasPrice;
    const after = await ethers.provider.getBalance(client.address);

    expect(after + gas - before).to.equal(AMOUNT);
    expect((await escrow.getTask(taskId)).status).to.equal(7n); // Cancelled
  });

  it("cannot be called before the deadline", async function () {
    const { taskId } = await fundedTask(2 * HOUR + 120);
    await expect(escrow.connect(client).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "DeadlineNotPassed");
  });

  it("cannot be called by anyone but the client", async function () {
    const { taskId, deadline } = await fundedTask(HOUR + 120);
    await mineTo(deadline + 1);
    await expect(escrow.connect(stranger).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "NotClient");
  });

  it("cannot drain a task the worker already submitted", async function () {
    const { taskId, deadline } = await fundedTask(HOUR + 120);
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await mineTo(deadline + 1);
    await expect(escrow.connect(client).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "NotActionable");
  });

  it("a worker can still submit at the exact deadline (no race with the refund)", async function () {
    const { taskId, deadline } = await fundedTask(HOUR + 120);
    await ethers.provider.send("evm_setNextBlockTimestamp", [deadline]);
    await expect(
      escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)))
    ).to.emit(escrow, "TaskSubmitted");
    await expect(escrow.connect(client).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "NotActionable");
  });

  it("cannot be called twice", async function () {
    const { taskId, deadline } = await fundedTask(HOUR + 120);
    await mineTo(deadline + 1);
    await escrow.connect(client).refundExpiredTask(taskId);
    await expect(escrow.connect(client).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "NotActionable");
  });
});
