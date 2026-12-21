const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { attestationArgs, hashStruct } = require("./helpers/attestation.cjs");

/**
 * Adversarial sweep of CovenantArbitration V5.
 *
 * Same shape as the escrow sweep: every privileged call from the wrong caller, the
 * sequences a careless arbiter or a hostile party actually produces (a second
 * dispute, a ruling after the dispute was voided, a ruling on a task that already
 * resolved, a second settle), and the stake arithmetic at wei granularity.
 */

const HOUR = 60 * 60;
const AMOUNT = ethers.parseEther("0.5");
const MIN_STAKE = ethers.parseEther("0.001");

const RULING = { None: 0, ClientWins: 1, WorkerWins: 2, Split: 3 };
const STATUS = { Funded: 2, Submitted: 3, Disputed: 4, Completed: 5, Cancelled: 7, Settled: 8 };

function errName(error) {
  const message = String((error && error.message) || "");
  const custom = /reverted with custom error '(?:[^']*\.)?(\w+)\(/.exec(message);
  if (custom) return custom[1];
  const reason = /reverted with reason string '([^']*)'/.exec(message);
  if (reason) return reason[1];
  return "unexpected:" + message.slice(0, 90);
}

async function attempt(call) {
  try {
    await call();
    return "ok";
  } catch (error) {
    return errName(error);
  }
}

describe("Adversarial — CovenantArbitration V5", function () {
  let identity, escrow, arbitration;
  let owner, client, worker, verifier, arbiter, stranger;

  beforeEach(async function () {
    [owner, client, worker, verifier, arbiter, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [MIN_STAKE, owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
    await escrow.setVerifier(verifier.address);

    const Arbitration = await ethers.getContractFactory("CovenantArbitration");
    arbitration = await upgrades.deployProxy(
      Arbitration,
      [await escrow.getAddress(), arbiter.address],
      { kind: "uups" }
    );
    await escrow.setAuthorizedArbitration(await arbitration.getAddress());
    await arbitration.connect(arbiter).postArbiterBond({ value: ethers.parseEther("1") });
  });

  async function now() {
    return (await ethers.provider.getBlock("latest")).timestamp;
  }

  /** A funded task, disputed by the client, with a dispute record open. */
  async function disputedTask({ submitted = false } = {}) {
    const deadline = (await now()) + HOUR + 120;
    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();
    if (submitted) await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    await arbitration.connect(client).createDispute(taskId, ethers.ZeroHash);
    const disputeId = await arbitration.disputeCount();
    return { taskId, disputeId, deadline };
  }

  async function signRuling(disputeId, ruling, splitBps) {
    const { chainId } = await ethers.provider.getNetwork();
    const message = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, ruling, splitBps, chainId, await arbitration.getAddress()]
    );
    return arbiter.signMessage(ethers.getBytes(message));
  }

  async function rule(disputeId, ruling, splitBps) {
    await arbitration.connect(arbiter).submitRuling(disputeId, ruling, splitBps, await signRuling(disputeId, ruling, splitBps));
  }

  // ── 1. party authorisation ─────────────────────────────────────────────────

  describe("1. who may call what", function () {
    it("createDispute is party-only and refuses a task that cannot be disputed", async function () {
      const { taskId } = await disputedTask();
      // A stranger cannot open a dispute on someone else's task.
      await expect(arbitration.connect(stranger).createDispute(taskId, ethers.ZeroHash))
        .to.be.revertedWithCustomError(arbitration, "NotParty");

      // Neither can anyone open one on a task id that does not exist.
      await expect(arbitration.connect(client).createDispute(9999, ethers.ZeroHash))
        .to.be.revertedWithCustomError(arbitration, "NotDisputable");

      // Nor on a task that already finished.
      const deadline = (await now()) + HOUR + 120;
      await escrow.connect(client).createTask(ethers.ZeroAddress, AMOUNT, deadline, ethers.ZeroHash, { value: 0 });
      const fresh = await escrow.taskCount();
      await escrow.connect(client).fundTask(fresh, { value: AMOUNT });
      await escrow.connect(client).cancelTask(fresh);
      await expect(arbitration.connect(client).createDispute(fresh, ethers.ZeroHash))
        .to.be.revertedWithCustomError(arbitration, "NotDisputable");
    });

    it("stakeForDispute is party-only, needs the minimum, and needs a dispute", async function () {
      const { disputeId } = await disputedTask();
      await expect(
        arbitration.connect(stranger).stakeForDispute(disputeId, { value: MIN_STAKE })
      ).to.be.revertedWithCustomError(arbitration, "NotParty");
      await expect(
        arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE - 1n })
      ).to.be.revertedWithCustomError(arbitration, "InsufficientStake");
      await expect(
        arbitration.connect(client).stakeForDispute(9999, { value: MIN_STAKE })
      ).to.be.revertedWithCustomError(arbitration, "DisputeNotFound");

      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: MIN_STAKE });
      const dispute = await arbitration.getDispute(disputeId);
      expect(dispute.clientStake).to.equal(MIN_STAKE);
      expect(dispute.workerStake).to.equal(MIN_STAKE);
    });

    it("submitRuling is arbiter-only, bounded, and one-shot", async function () {
      const { disputeId } = await disputedTask();
      const good = await signRuling(disputeId, RULING.Split, 5000);

      await expect(arbitration.connect(stranger).submitRuling(disputeId, RULING.Split, 5000, good))
        .to.be.revertedWithCustomError(arbitration, "NotArbiter");
      await expect(arbitration.connect(arbiter).submitRuling(disputeId, 0, 5000, good))
        .to.be.revertedWithCustomError(arbitration, "InvalidRuling");
      await expect(arbitration.connect(arbiter).submitRuling(disputeId, 4, 5000, good))
        .to.be.revertedWithCustomError(arbitration, "InvalidRuling");
      await expect(arbitration.connect(arbiter).submitRuling(disputeId, RULING.Split, 10001, good))
        .to.be.revertedWithCustomError(arbitration, "InvalidSplit");
      await expect(arbitration.connect(arbiter).submitRuling(9999, RULING.Split, 5000, good))
        .to.be.revertedWithCustomError(arbitration, "DisputeNotFound");
      await expect(arbitration.connect(arbiter).submitRuling(disputeId, RULING.Split, 5000, await signRuling(disputeId, RULING.Split, 4000)))
        .to.be.revertedWithCustomError(arbitration, "InvalidArbiterSignature");

      await arbitration.connect(arbiter).submitRuling(disputeId, RULING.Split, 5000, good);
      await expect(
        arbitration.connect(arbiter).submitRuling(disputeId, RULING.ClientWins, 0, await signRuling(disputeId, RULING.ClientWins, 0))
      ).to.be.revertedWithCustomError(arbitration, "AlreadyRuled");
    });

    it("a stranger cannot void inside the window; the arbiter can", async function () {
      const { taskId, disputeId } = await disputedTask();
      // The escrow owner can settle a disputed task without going through arbitration,
      // which leaves this dispute record open against a Settled task.
      await escrow.connect(owner).settleDisputedTask(taskId, 5000);
      await expect(arbitration.connect(stranger).voidDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "VoidWindowNotPassed");
      await arbitration.connect(arbiter).voidDispute(disputeId);
      await expect(arbitration.connect(arbiter).voidDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "AlreadySettled");
    });

    it("admin calls are owner-only", async function () {
      for (const [fn, args] of [
        ["setArbiter", [stranger.address]],
        ["setEscrow", [stranger.address]],
        ["pause", []],
        ["unpause", []],
        ["emergencyWithdraw", [stranger.address, 1]],
      ]) {
        await expect(arbitration.connect(stranger)[fn](...args))
          .to.be.revertedWith("Ownable: caller is not the owner");
      }
    });
  });

  // ── 2. sequences that should not pay twice or strand money ─────────────────

  describe("2. settle, void and ruling sequences", function () {
    it("a ruling cannot land on a dispute that was already voided", async function () {
      const { taskId, disputeId } = await disputedTask();
      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await escrow.connect(owner).settleDisputedTask(taskId, 5000);
      await arbitration.connect(arbiter).voidDispute(disputeId);

      // The dispute is closed: a late ruling must not reopen it.
      const late = await attempt(() => rule(disputeId, RULING.ClientWins, 0));
      expect(late, "a ruling after void").to.equal("AlreadySettled");
    });

    it("a ruling on a task that resolved elsewhere cannot be settled, and the stakes still come back", async function () {
      const { taskId, disputeId } = await disputedTask();
      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: MIN_STAKE });

      // The arbiter rules, but the escrow is settled directly before arbitration lands.
      await rule(disputeId, RULING.ClientWins, 0);
      await escrow.connect(owner).settleDisputedTask(taskId, 5000);

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await expect(arbitration.connect(stranger).settleDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "NotDisputable");

      const before = await ethers.provider.getBalance(await arbitration.getAddress());
      // Two stakes, plus the arbiter bond this contract is holding on purpose.
      expect(before).to.equal(2n * MIN_STAKE + (await arbitration.arbiterBond()));

      await arbitration.connect(arbiter).voidDispute(disputeId);
      // The stakes are back with their owners; the only money left here is the
      // arbiter bond, which this contract holds on purpose.
      expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
      expect(await arbitration.totalStaked()).to.equal(0);
    });

    it("settling twice pays once and the second call is refused", async function () {
      const { disputeId } = await disputedTask();
      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: MIN_STAKE });
      await rule(disputeId, RULING.WorkerWins, 0);

    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await arbitration.connect(stranger).settleDispute(disputeId);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await expect(arbitration.connect(stranger).settleDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "AlreadySettled");
      // The stakes are back with their owners; the only money left here is the
      // arbiter bond, which this contract holds on purpose.
      expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
      expect(await arbitration.totalStaked()).to.equal(0);
    });

    it("settle before a ruling is refused", async function () {
      const { disputeId } = await disputedTask();
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await expect(arbitration.connect(stranger).settleDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "NotRuled");
    });

    it("a second dispute on the same task is refused while the first is open", async function () {
      // createDispute used to accept the same task twice. A client that lost the
      // receipt and retried created a second dispute while the first held the
      // stakes, and the retry instruction in corven_task told it to do exactly
      // that. One open dispute per task makes the retry safe: it reverts and the
      // marker names the dispute that already exists.
      const { taskId, disputeId } = await disputedTask();
      await expect(arbitration.connect(worker).createDispute(taskId, ethers.ZeroHash))
        .to.be.revertedWithCustomError(arbitration, "DisputeAlreadyFiled");
      expect(await arbitration.disputeCount()).to.equal(disputeId);
      expect(await arbitration.openDisputeOfTask(taskId)).to.equal(disputeId);

      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await rule(disputeId, RULING.ClientWins, 0);
      await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
      await network.provider.send("evm_mine", []);
      await arbitration.connect(stranger).settleDispute(disputeId);

      // Settling clears the marker, so a genuinely new dispute can be filed after
      // the first is closed.
      expect(await arbitration.openDisputeOfTask(taskId)).to.equal(0n);
      expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
      expect(await arbitration.totalStaked()).to.equal(0);
      expect((await escrow.getTask(taskId)).status).to.equal(BigInt(STATUS.Settled));
    });
  });

  // ── 3. stake arithmetic ───────────────────────────────────────────────────

  describe("3. stake arithmetic", function () {
    it("slashing at odd wei never loses or mints a wei", async function () {
      const { disputeId } = await disputedTask();
      const clientStake = MIN_STAKE + 1n; // odd wei
      const workerStake = MIN_STAKE + 3n;
      await arbitration.connect(client).stakeForDispute(disputeId, { value: clientStake });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: workerStake });
      await rule(disputeId, RULING.ClientWins, 0);

      const clientBefore = await ethers.provider.getBalance(client.address);
      const workerBefore = await ethers.provider.getBalance(worker.address);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      const tx = await arbitration.connect(stranger).settleDispute(disputeId);
      const receipt = await tx.wait();
      void receipt;

      const slash = (workerStake * 5000n) / 10000n; // floor
      const clientGain = (await ethers.provider.getBalance(client.address)) - clientBefore;
      const workerGain = (await ethers.provider.getBalance(worker.address)) - workerBefore;
      // ClientWins: the client also takes the whole escrow, not just the stakes.
      expect(clientGain, "client takes the escrow, its stake and the floored slash")
        .to.equal(AMOUNT + clientStake + slash);
      expect(workerGain, "worker keeps the remainder of its stake").to.equal(workerStake - slash);
      // Every wei in the escrow and in both stakes lands somewhere.
      expect(clientGain + workerGain).to.equal(AMOUNT + clientStake + workerStake);
      // The stakes are back with their owners; the only money left here is the
      // arbiter bond, which this contract holds on purpose.
      expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
    });

    it("a split award returns both stakes untouched", async function () {
      const { disputeId } = await disputedTask();
      const clientStake = MIN_STAKE + 7n;
      const workerStake = MIN_STAKE + 11n;
      await arbitration.connect(client).stakeForDispute(disputeId, { value: clientStake });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: workerStake });
      await rule(disputeId, RULING.Split, 6000);

      const clientBefore = await ethers.provider.getBalance(client.address);
      const workerBefore = await ethers.provider.getBalance(worker.address);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await arbitration.connect(stranger).settleDispute(disputeId);
      // A 6000 bps worker split means the client takes 4000 bps of the escrow.
      const clientEscrow = (AMOUNT * 4000n) / 10000n;
      expect((await ethers.provider.getBalance(client.address)) - clientBefore)
        .to.equal(clientEscrow + clientStake);
      expect((await ethers.provider.getBalance(worker.address)) - workerBefore)
        .to.equal(AMOUNT - clientEscrow + workerStake);
    });

    it("worker wins slashes the client's stake, client wins slashes the worker's", async function () {
      const { disputeId } = await disputedTask();
      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: MIN_STAKE });
      await rule(disputeId, RULING.WorkerWins, 0);

      const workerBefore = await ethers.provider.getBalance(worker.address);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await arbitration.connect(stranger).settleDispute(disputeId);
      const slash = (MIN_STAKE * 5000n) / 10000n;
      // The worker also receives the escrow itself, so only the stake part is checked.
      expect((await ethers.provider.getBalance(worker.address)) - workerBefore).to.equal(AMOUNT + MIN_STAKE + slash);
    });

    it("the owner can never withdraw money staked for a dispute", async function () {
      const { disputeId } = await disputedTask();
      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: MIN_STAKE });

      expect(await arbitration.totalStaked()).to.equal(2n * MIN_STAKE);
      await expect(arbitration.connect(owner).emergencyWithdraw(owner.address, 1))
        .to.be.revertedWithCustomError(arbitration, "ExcessiveWithdraw");
    });

    it("the owner can still take a genuine surplus", async function () {
      // Someone sends ETH to the contract by mistake: that is not a stake.
      await stranger.sendTransaction({ to: await arbitration.getAddress(), value: ethers.parseEther("0.01") });
      expect(await arbitration.totalStaked()).to.equal(0);
      await arbitration.connect(owner).emergencyWithdraw(owner.address, ethers.parseEther("0.001"));
    });
  });

  // ── 4. the staleness window ────────────────────────────────────────────────

  describe("4. voiding an unruled dispute after the staleness window", function () {
    /** A dispute with both stakes in, and the window set to its 1-hour minimum. */
    async function fundedDispute() {
      await arbitration.connect(owner).setDisputeVoidWindow(await arbitration.MIN_VOID_WINDOW());
      const { taskId, disputeId } = await disputedTask();
      await arbitration.connect(client).stakeForDispute(disputeId, { value: MIN_STAKE });
      await arbitration.connect(worker).stakeForDispute(disputeId, { value: MIN_STAKE });
      return { taskId, disputeId };
    }

    it("a stranger cannot void before the window has passed", async function () {
      const { disputeId } = await fundedDispute();
      // A quarter of the way in: still closed. Every block, including the reverted
      // attempts, advances the clock by a second, so leave margin.
      await network.provider.send("evm_increaseTime", [900]);
      await network.provider.send("evm_mine");
      await expect(arbitration.connect(stranger).voidDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "VoidWindowNotPassed");

      // Most of the way in, still short of the window: still closed.
      await network.provider.send("evm_increaseTime", [2000]);
      await network.provider.send("evm_mine");
      await expect(arbitration.connect(stranger).voidDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "VoidWindowNotPassed");
      expect(await arbitration.totalStaked()).to.equal(2n * MIN_STAKE);
    });

    it("after the window anyone can void, both stakes go back, and the event carries the window", async function () {
      const { taskId, disputeId } = await fundedDispute();
      const window = await arbitration.disputeVoidWindow();
      await network.provider.send("evm_increaseTime", [Number(window) + 2]);
      await network.provider.send("evm_mine");

      const clientBefore = await ethers.provider.getBalance(client.address);
      const workerBefore = await ethers.provider.getBalance(worker.address);
      const receipt = await (await arbitration.connect(stranger).voidDispute(disputeId)).wait();

      const event = receipt.logs
        .map((log) => { try { return arbitration.interface.parseLog(log); } catch { return null; } })
        .find((parsed) => parsed && parsed.name === "DisputeVoidedAfterWindow");
      expect(event, "DisputeVoidedAfterWindow must be emitted").to.not.equal(undefined);
      expect(event.args.window).to.equal(window);

      expect((await ethers.provider.getBalance(client.address)) - clientBefore).to.equal(MIN_STAKE);
      expect((await ethers.provider.getBalance(worker.address)) - workerBefore).to.equal(MIN_STAKE);
      expect(await arbitration.totalStaked()).to.equal(0);
      // The stakes are back with their owners; the only money left here is the
      // arbiter bond, which this contract holds on purpose.
      expect(await ethers.provider.getBalance(await arbitration.getAddress())).to.equal(await arbitration.arbiterBond());
      expect((await arbitration.getDispute(disputeId)).clientStake).to.equal(0);

      expect((await escrow.getTask(taskId)).status).to.equal(BigInt(STATUS.Disputed));
      await escrow.connect(owner).settleDisputedTask(taskId, 5000);
      expect((await escrow.getTask(taskId)).status).to.equal(BigInt(STATUS.Settled));

      // No ruling is on record, so a settlement attempt is refused for that reason
      // first: a voided unruled dispute can never be settled.
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await expect(arbitration.connect(stranger).settleDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "NotRuled");
    });

    it("a ruling inside the window takes precedence over the window", async function () {
      const { disputeId } = await fundedDispute();
      await rule(disputeId, RULING.Split, 5000);

      const window = await arbitration.disputeVoidWindow();
      await network.provider.send("evm_increaseTime", [Number(window) + 2]);
      await network.provider.send("evm_mine");

      await expect(arbitration.connect(stranger).voidDispute(disputeId))
        .to.be.revertedWithCustomError(arbitration, "NotArbiter");
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
      await arbitration.connect(stranger).settleDispute(disputeId);
      expect(await arbitration.totalStaked()).to.equal(0);
    });

    it("the window is bounded on both sides and owner-only", async function () {
      const min = await arbitration.MIN_VOID_WINDOW();
      const max = await arbitration.MAX_VOID_WINDOW();
      expect(min).to.equal(3600n);
      expect(max).to.equal(90n * 24n * 3600n);
      expect(await arbitration.disputeVoidWindow()).to.equal(14n * 24n * 3600n);

      for (const bad of [0n, min - 1n, max + 1n]) {
        await expect(arbitration.connect(owner).setDisputeVoidWindow(bad))
          .to.be.revertedWithCustomError(arbitration, "InvalidWindow");
      }
      await expect(arbitration.connect(stranger).setDisputeVoidWindow(min))
        .to.be.revertedWith("Ownable: caller is not the owner");

      await arbitration.connect(owner).setDisputeVoidWindow(min);
      expect(await arbitration.disputeVoidWindow()).to.equal(min);
      await arbitration.connect(owner).setDisputeVoidWindow(max);
      expect(await arbitration.disputeVoidWindow()).to.equal(max);
    });
  });
});
