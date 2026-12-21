const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");

/**
 * A (tool-layer report): MultiTokenEscrow had no client exit.
 *
 * verifyTask needs status 3, only submitWork sets it, and there was no cancel and
 * no deadline refund - so tokens escrowed for a worker who never submitted sat in
 * the contract permanently. The owner could not reach them either: they sit inside
 * totalHeld, which emergencyWithdraw treats as untouchable.
 */
describe("MultiTokenEscrow — the client can reclaim an expired task", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseUnits("100", 6);

  let escrow, token;
  let owner, client, worker, stranger;

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;
  const pass = async (s) => {
    await network.provider.send("evm_increaseTime", [s]);
    await network.provider.send("evm_mine", []);
  };

  beforeEach(async function () {
    [owner, client, worker, stranger] = await ethers.getSigners();

    const Token = await ethers.getContractFactory("MockERC20");
    token = await Token.deploy("USD Coin", "USDC", ethers.parseUnits("1000000", 6));

    const Escrow = await ethers.getContractFactory("MultiTokenEscrow");
    escrow = await upgrades.deployProxy(Escrow, [owner.address], { kind: "uups" });
    await escrow.setAcceptedToken(await token.getAddress(), true);
    await token.mint(client.address, AMOUNT * 10n);
    await token.connect(client).approve(await escrow.getAddress(), AMOUNT * 10n);
  });

  async function fundedTask() {
    await escrow
      .connect(client)
      .createTaskERC20(worker.address, await token.getAddress(), AMOUNT, (await now()) + 2 * HOUR);
    return escrow.taskCount();
  }

  it("returns the tokens to the client once the deadline has passed with no submission", async function () {
    const taskId = await fundedTask();
    const escrowAddress = await escrow.getAddress();
    expect(await token.balanceOf(escrowAddress)).to.equal(AMOUNT);
    expect(await escrow.totalHeld(await token.getAddress())).to.equal(AMOUNT);

    await pass(3 * HOUR);
    await expect(escrow.connect(client).refundExpiredTask(taskId)).to.emit(escrow, "TaskRefunded");

    expect(await token.balanceOf(client.address)).to.equal(AMOUNT * 10n);
    expect(await token.balanceOf(escrowAddress)).to.equal(0n);
    expect(await escrow.totalHeld(await token.getAddress())).to.equal(0n);
  });

  it("refuses before the deadline, so a worker is never raced out of a submission", async function () {
    const taskId = await fundedTask();
    await expect(escrow.connect(client).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "DeadlineNotPassed");
  });

  it("refuses anyone but the client", async function () {
    const taskId = await fundedTask();
    await pass(3 * HOUR);
    await expect(escrow.connect(stranger).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "NotClient");
    await expect(escrow.connect(worker).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "NotClient");
  });

  it("refuses a task that was submitted: verifyTask decides that money", async function () {
    const taskId = await fundedTask();
    await escrow.connect(worker).submitWork(taskId);
    await pass(3 * HOUR);
    await expect(escrow.connect(client).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "InvalidTask");
  });

  it("cannot be used twice, and leaves nothing for the owner to take", async function () {
    const taskId = await fundedTask();
    await pass(3 * HOUR);
    await escrow.connect(client).refundExpiredTask(taskId);
    await expect(escrow.connect(client).refundExpiredTask(taskId))
      .to.be.revertedWithCustomError(escrow, "InvalidTask");
    await expect(
      escrow.connect(owner).emergencyWithdraw(await token.getAddress(), 1n)
    ).to.be.revertedWithCustomError(escrow, "ExcessiveWithdraw");
  });
});
