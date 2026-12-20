const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { submitVerdict } = require("./helpers/verdict.cjs");
const { attestationArgs, hashStruct } = require("./helpers/attestation.cjs");

/**
 * S8 regression: emergencyWithdraw() must never be able to reach funds that
 * belong to an outstanding task.
 *
 * Before the fix the only ceiling was 10% of the current balance per call, so
 * repeated calls took user escrow, not protocol revenue.
 */
describe("CovenantEscrow — owner cannot drain escrow", function () {
  let escrow, owner, client, worker, stranger, verifier;
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.01");

  beforeEach(async function () {
    [owner, client, worker, stranger, verifier] = await ethers.getSigners();
    const Factory = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Factory, [owner.address], { kind: "uups" });
    await escrow.waitForDeployment();
  });

  async function fundedTask() {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow.connect(client).createTask(worker.address, AMOUNT, now + HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    return 1n;
  }

  it("tracks the escrowed total when a task is funded", async function () {
    await fundedTask();
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);
  });

  it("refuses to withdraw anything while every wei is owed to a task", async function () {
    await fundedTask();
    await expect(escrow.connect(owner).emergencyWithdraw(owner.address, 1n))
      .to.be.revertedWithCustomError(escrow, "ExcessiveWithdraw");
  });

  it("repeated calls cannot reach escrow: only the surplus is withdrawable", async function () {
    await fundedTask();
    const surplus = ethers.parseEther("0.001");
    await stranger.sendTransaction({ to: await escrow.getAddress(), value: surplus });

    for (let round = 0; round < 40; round++) {
      const balance = await ethers.provider.getBalance(await escrow.getAddress());
      const escrowed = await escrow.totalEscrowed();
      const available = balance - escrowed;
      const rateCap = balance / 10n;
      const slice = available < rateCap ? available : rateCap;
      if (slice === 0n) break;
      await escrow.connect(owner).emergencyWithdraw(owner.address, slice);
    }

    // the escrow survived every call
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.be.gte(AMOUNT);
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
    await expect(escrow.connect(owner).emergencyWithdraw(owner.address, 1n))
      .to.be.revertedWithCustomError(escrow, "ExcessiveWithdraw");
  });

  it("releases the accounting once the task pays out", async function () {
    const taskId = await fundedTask();
    await escrow.setVerifier(verifier.address);
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await submitVerdict(escrow, verifier, { taskId, worker: worker.address,  score: 90 });
    const chainId = (await ethers.provider.getNetwork()).chainId;
    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint256", "address"],
      [taskId, chainId, await escrow.getAddress()]
    );
    const sig = await client.signMessage(ethers.getBytes(message));
    await escrow.connect(stranger).completeTask(taskId, sig);

    expect(await escrow.totalEscrowed()).to.equal(0n);
    for (let i = 0; i < 12; i++) {
      const balance = await ethers.provider.getBalance(await escrow.getAddress());
      if (balance === 0n) break;
      await escrow.connect(owner).emergencyWithdraw(owner.address, balance / 10n);
    }
    expect(await ethers.provider.getBalance(await escrow.getAddress())).to.be.lt(AMOUNT);
  });

  it("releases the accounting on cancel, fail and deadline refund", async function () {
    let now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow.connect(client).createTask(ethers.ZeroAddress, AMOUNT, now + HOUR + 120, ethers.ZeroHash, { value: 0 });
    await escrow.connect(client).fundTask(1n, { value: AMOUNT });
    await escrow.connect(client).cancelTask(1n);
    expect(await escrow.totalEscrowed()).to.equal(0n);

    now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow.connect(client).createTask(worker.address, AMOUNT, now + HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    await escrow.connect(owner).failTask(2n, ethers.ZeroHash);
    expect(await escrow.totalEscrowed()).to.equal(0n);

    now = (await ethers.provider.getBlock("latest")).timestamp;
    const deadline = now + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
    await ethers.provider.send("evm_setNextBlockTimestamp", [deadline + 1]);
    await escrow.connect(client).refundExpiredTask(3n);
    expect(await escrow.totalEscrowed()).to.equal(0n);
  });
});
