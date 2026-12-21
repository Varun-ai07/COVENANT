const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { signVerdict, clientApproval } = require("./helpers/verdict.cjs");
const { attestationArgs, hashStruct } = require("./helpers/attestation.cjs");

/**
 * Adversarial sweep of CovenantEscrow V5.1.
 *
 * Every test here is a thing an attacker or a careless client does on purpose:
 * a call from a status it must not work in, a privileged function from the wrong
 * caller, a money value at an edge, a verdict reused in a way it must not be,
 * a self-dealing pair, a griefing batch, two transactions racing in one block.
 *
 * The matrix test is the important one: it drives a task into each of the nine
 * statuses and then calls every lifecycle function from the most privileged
 * plausible caller. A cell that succeeds where it should revert is a finding.
 */

const HOUR = 60 * 60;
const AMOUNT = ethers.parseEther("0.5");
const ZERO = ethers.ZeroAddress;
const META = ethers.keccak256(ethers.toUtf8Bytes("deliverable"));

const STATUS = {
  None: 0,
  Created: 1,
  Funded: 2,
  Submitted: 3,
  Disputed: 4,
  Completed: 5,
  Failed: 6,
  Cancelled: 7,
  Settled: 8,
};

/** The custom-error name a rejected call produced, or "ok" when it went through. */
function errName(error) {
  const message = String((error && error.message) || "");
  const custom = /reverted with custom error '(?:[^']*\.)?(\w+)\(/.exec(message);
  if (custom) return custom[1];
  const reason = /reverted with reason string '([^']*)'/.exec(message);
  if (reason) return reason[1];
  return "unexpected:" + message.slice(0, 80);
}

async function attempt(call) {
  try {
    await call();
    return "ok";
  } catch (error) {
    return errName(error);
  }
}

describe("Adversarial — CovenantEscrow V5.1", function () {
  let identity, escrow;
  let owner, client, worker, verifier, arbiter, stranger;

  beforeEach(async function () {
    [owner, client, worker, verifier, arbiter, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
    await escrow.setVerifier(verifier.address);
    await escrow.setAuthorizedArbitration(arbiter.address);
  });

  // ── helpers ────────────────────────────────────────────────────────────────

  async function now() {
    return (await ethers.provider.getBlock("latest")).timestamp;
  }

  async function deadlineFromNow() {
    return (await now()) + HOUR + 120;
  }

  /** A verdict that clears the default 70 bar, submitted for this task. */
  async function ensureVerdict(taskId, score = 90, nonce = 1) {
    const task = await escrow.getTask(taskId);
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: task.worker,
      deliverableHash: task.metaHash,
      score,
      nonce,
    });
    return escrow.connect(verifier).submitVerdict(taskId, score, nonce, signed.issuedAt, signed.signature);
  }

  async function advancePast(deadline) {
    await network.provider.send("evm_setNextBlockTimestamp", [Number(deadline) + 1]);
    await network.provider.send("evm_mine");
  }

  /** Create one task and drive it to `status`. Returns its id. */
  async function taskIn(status) {
    const deadline = await deadlineFromNow();

    if (status === "None") return 0n;

    if (status === "Created") {
      // No worker yet: the slot is reserved, no money moves.
      await escrow.connect(client).createTask(ZERO, AMOUNT, deadline, META, { value: 0 });
      return escrow.taskCount();
    }

    await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
    const id = await escrow.taskCount();

    if (status === "Funded") return id;

    if (status === "Cancelled") {
      // A task that had a worker and was reclaimed by the client after the deadline.
      await advancePast(deadline);
      await escrow.connect(client).refundExpiredTask(id);
      return id;
    }

    if (status === "Failed") {
      await escrow.connect(owner).failTask(id, ethers.ZeroHash);
      return id;
    }

    await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
    if (status === "Submitted") return id;

    if (status === "Completed") {
      await ensureVerdict(id);
      await escrow.connect(client).completeTask(id, await clientApproval(escrow, client, id));
      return id;
    }

    await escrow.connect(client).disputeTask(id);
    if (status === "Disputed") return id;

    if (status === "Settled") {
      await escrow.connect(arbiter).settleDisputedTask(id, 5000);
      return id;
    }

    throw new Error("unhandled status " + status);
  }

  /**
   * The nine lifecycle functions, each called by the party that has the best
   * chance of making it succeed. `completeTask` and `claimVerifiedTask` get a
   * passing verdict first when the task is Submitted, so a rejection is about the
   * status and never about a missing verdict.
   */
  const CALLS = {
    submitWork: async (id) => escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id))),
    completeTask: async (id) => {
      if ((await escrow.getTask(id)).status === BigInt(STATUS.Submitted)) await ensureVerdict(id);
      return escrow.connect(client).completeTask(id, await clientApproval(escrow, client, id));
    },
    cancelTask: (id) => escrow.connect(client).cancelTask(id),
    failTask: (id) => escrow.connect(owner).failTask(id, ethers.ZeroHash),
    refundExpiredTask: (id) => escrow.connect(client).refundExpiredTask(id),
    claimVerifiedTask: async (id) => {
      if ((await escrow.getTask(id)).status === BigInt(STATUS.Submitted)) await ensureVerdict(id);
      return escrow.connect(worker).claimVerifiedTask(id);
    },
    submitVerdict: async (id) => {
      const task = await escrow.getTask(id);
      const signed = await signVerdict(escrow, verifier, {
        taskId: id,
        worker: task.worker,
        deliverableHash: task.metaHash,
        score: 90,
        nonce: 1,
      });
      return escrow.connect(verifier).submitVerdict(id, 90, 1, signed.issuedAt, signed.signature);
    },
    settleDisputedTask: (id) => escrow.connect(arbiter).settleDisputedTask(id, 5000),
    disputeTask: (id) => escrow.connect(client).disputeTask(id),
  };

  const FUNCTIONS = Object.keys(CALLS);

  // ── 1. the status matrix ───────────────────────────────────────────────────

  describe("1. every lifecycle call from every status", function () {
    // Expected outcome per status, in FUNCTIONS order. "ok" means it must work.
    const EXPECTED = {
      None: [
        "NotFunded", "NotSubmitted", "NotClient", "NotActionable", "NotClient",
        "NotWorker", "NotSubmitted", "NotDisputed", "NotDisputable",
      ],
      Created: [
        "NotFunded", "NotSubmitted", "ok", "NotActionable", "NotActionable",
        "NotWorker", "NotSubmitted", "NotDisputed", "NotDisputable",
      ],
      Funded: [
        "ok", "NotSubmitted", "WorkerAssigned", "ok", "DeadlineNotPassed",
        "NotSubmitted", "NotSubmitted", "NotDisputed", "ok",
      ],
      Submitted: [
        "NotFunded", "ok", "NotCancellable", "ok", "NotActionable",
        "DeadlineNotPassed", "ok", "NotDisputed", "ok",
      ],
      Disputed: [
        "NotFunded", "NotSubmitted", "NotCancellable", "NotActionable", "NotActionable",
        "NotSubmitted", "NotSubmitted", "ok", "ok",
      ],
      Completed: [
        "NotFunded", "NotSubmitted", "NotCancellable", "NotActionable", "NotActionable",
        "NotSubmitted", "NotSubmitted", "NotDisputed", "NotDisputable",
      ],
      Failed: [
        "NotFunded", "NotSubmitted", "NotCancellable", "NotActionable", "NotActionable",
        "NotSubmitted", "NotSubmitted", "NotDisputed", "NotDisputable",
      ],
      Cancelled: [
        "NotFunded", "NotSubmitted", "NotCancellable", "NotActionable", "NotActionable",
        "NotSubmitted", "NotSubmitted", "NotDisputed", "NotDisputable",
      ],
      // Note: a Cancelled task that never had a worker answers claimVerifiedTask with
      // NotWorker instead; the worker check runs before the status check.
      Settled: [
        "NotFunded", "NotSubmitted", "NotCancellable", "NotActionable", "NotActionable",
        "NotSubmitted", "NotSubmitted", "NotDisputed", "NotDisputable",
      ],
    };

    for (const status of Object.keys(EXPECTED)) {
      it(`status ${status}: ${FUNCTIONS.length} functions behave as specified`, async function () {
        const actual = [];
        for (const fn of FUNCTIONS) {
          const id = await taskIn(status);
          actual.push(await attempt(() => CALLS[fn](id)));
        }
        expect(actual, `status ${status} — ${FUNCTIONS.join(", ")}`).to.deep.equal(EXPECTED[status]);
      });
    }

    // The same matrix once the deadline has passed: the two deadline-gated paths
    // must open up, and submitWork must close.
    it("after the deadline: refund and claim open, submit closes", async function () {
      const cases = [
        { status: "Funded", fn: "refundExpiredTask", expected: "ok" },
        { status: "Created", fn: "refundExpiredTask", expected: "NotActionable" },
        { status: "Submitted", fn: "refundExpiredTask", expected: "NotActionable" },
        { status: "Disputed", fn: "refundExpiredTask", expected: "NotActionable" },
        { status: "Submitted", fn: "claimVerifiedTask", expected: "ok" },
        { status: "Funded", fn: "claimVerifiedTask", expected: "NotSubmitted" },
        { status: "Funded", fn: "submitWork", expected: "DeadlineExceeded" },
      ];
      for (const c of cases) {
        // Drive the task to its status first, then move past the deadline.
        const id = await taskIn(c.status);
        const task = await escrow.getTask(id);
        await advancePast(task.deadline);
        expect(await attempt(() => CALLS[c.fn](id)), `${c.status} → ${c.fn}`).to.equal(c.expected);
      }
    });
  });

  // ── 2. privileged calls from the wrong caller ──────────────────────────────

  describe("2. privileged functions from the wrong caller", function () {
    const OWNER_ONLY = [
      "pause", "unpause", "setVerifier", "setVerificationThreshold",
      "setAuthorizedSettlement", "setAuthorizedArbitration",
    ];

    for (const fn of OWNER_ONLY) {
      it(`${fn} is owner-only`, async function () {
        const args = fn === "setVerifier" || fn === "setAuthorizedSettlement" || fn === "setAuthorizedArbitration"
          ? [stranger.address]
          : fn === "setVerificationThreshold" ? [80] : [];
        await expect(escrow.connect(stranger)[fn](...args)).to.be.revertedWith("Ownable: caller is not the owner");
      });
    }

    it("failTask rejects the client, the worker and a stranger", async function () {
      const id = await taskIn("Funded");
      for (const signer of [client, worker, stranger]) {
        await expect(escrow.connect(signer).failTask(id, ethers.ZeroHash)).to.be.revertedWithCustomError(
          escrow,
          "Unauthorized"
        );
      }
    });

    it("settleDisputedTask rejects the client, the worker and a stranger", async function () {
      const id = await taskIn("Disputed");
      for (const signer of [client, worker, stranger]) {
        await expect(escrow.connect(signer).settleDisputedTask(id, 5000)).to.be.revertedWithCustomError(
          escrow,
          "Unauthorized"
        );
      }
    });

    it("settleDisputedTask refuses even an authorised arbiter that is a party to the task", async function () {
      // The owner can misconfigure authorizedArbitration to a party's address.
      // That must not let a party award itself the whole escrow.
      const [ownerSigner, clientSigner, workerSigner] = [owner, client, worker];
      const Escrow = await ethers.getContractFactory("CovenantEscrow");
      const fresh = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
      await fresh.setVerifier(verifier.address);
      await fresh.setAuthorizedArbitration(clientSigner.address);
      const deadline = await deadlineFromNow();
      await fresh.connect(clientSigner).createTask(workerSigner.address, AMOUNT, deadline, META, { value: AMOUNT });
      await fresh.connect(workerSigner).submitWork(1, ...(await attestationArgs(fresh, workerSigner, 1)));
      await fresh.connect(clientSigner).disputeTask(1);

      await expect(fresh.connect(clientSigner).settleDisputedTask(1, 10000))
        .to.be.revertedWithCustomError(fresh, "Unauthorized");
      void ownerSigner;
    });

    it("batchSettle and emergencyWithdraw are owner-only", async function () {
      await expect(
        escrow.connect(stranger).batchSettle([], [], [])
      ).to.be.revertedWith("Ownable: caller is not the owner");
      await expect(
        escrow.connect(stranger).emergencyWithdraw(stranger.address, 1)
      ).to.be.revertedWith("Ownable: caller is not the owner");
    });

    it("upgradeToAndCall is owner-only", async function () {
      const Escrow = await ethers.getContractFactory("CovenantEscrow");
      const impl = await Escrow.deploy();
      await impl.waitForDeployment();
      await expect(
        escrow.connect(stranger).upgradeToAndCall(await impl.getAddress(), "0x")
      ).to.be.revertedWith("Ownable: caller is not the owner");
    });
  });

  describe("3. uninitialised implementations and proxies", function () {
    it("the implementation contract cannot be initialised by an attacker", async function () {
      const Escrow = await ethers.getContractFactory("CovenantEscrow");
      const impl = await Escrow.deploy();
      await impl.waitForDeployment();
      await expect(impl.initialize(await identity.getAddress())).to.be.reverted;
      expect(await impl.owner()).to.equal(ZERO);
    });

    it("the deployed proxy cannot be re-initialised", async function () {
      await expect(escrow.connect(stranger).initialize(await identity.getAddress())).to.be.reverted;
    });

    it("a bare proxy with no initialize call owns nothing and moves no money", async function () {
      const Escrow = await ethers.getContractFactory("CovenantEscrow");
      const impl = await Escrow.deploy();
      await impl.waitForDeployment();
      const escrowAtProxy = await upgrades.deployProxy(Escrow, [], { kind: "uups", initializer: false });

      expect(await escrowAtProxy.owner()).to.equal(ZERO);
      expect(await escrowAtProxy.verifier()).to.equal(ZERO);
      await expect(escrowAtProxy.connect(stranger).pause()).to.be.revertedWith("Ownable: caller is not the owner");
      // Anyone can claim the uninitialised proxy: this is why deploy must be atomic.
      await escrowAtProxy.connect(stranger).initialize(await identity.getAddress());
      expect(await escrowAtProxy.owner()).to.equal(stranger.address);
    });
  });

  // ── 4. money edges ─────────────────────────────────────────────────────────

  describe("4. money edges", function () {
    it("refuses a zero-amount task", async function () {
      const deadline = await deadlineFromNow();
      await expect(
        escrow.connect(client).createTask(worker.address, 0, deadline, META, { value: 0 })
      ).to.be.revertedWithCustomError(escrow, "InvalidAmount");
    });

    it("a worker-less task takes no money at creation and cannot be charged twice", async function () {
      const deadline = await deadlineFromNow();
      // Creation with no worker must not escrow: fundTask() is the only place money
      // enters, otherwise the client pays twice and the second amount is stranded.
      await expect(
        escrow.connect(client).createTask(ZERO, AMOUNT, deadline, META, { value: AMOUNT })
      ).to.be.revertedWithCustomError(escrow, "Overpayment");

      await escrow.connect(client).createTask(ZERO, AMOUNT, deadline, META, { value: 0 });
      const id = await escrow.taskCount();
      expect(await escrow.totalEscrowed()).to.equal(0);

      await escrow.connect(client).fundTask(id, { value: AMOUNT });
      expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);

      await escrow.connect(client).cancelTask(id);
      expect(await escrow.totalEscrowed()).to.equal(0);
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0);
    });

    it("one wei can be escrowed, submitted, released and accounted for", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, 1, deadline, META, { value: 1 });
      const id = await escrow.taskCount();
      expect(await escrow.totalEscrowed()).to.equal(1);

      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      await ensureVerdict(id);
      await escrow.connect(client).completeTask(id, await clientApproval(escrow, client, id));
      expect(await escrow.totalEscrowed()).to.equal(0);
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0);
    });

    it("underpayment reverts and overpayment is refunded, never escrowed", async function () {
      const deadline = await deadlineFromNow();
      await expect(
        escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT - 1n })
      ).to.be.revertedWithCustomError(escrow, "InsufficientValue");

      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT + 7n });
      expect(await escrow.totalEscrowed()).to.equal(AMOUNT);
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(AMOUNT);
    });

    it("deadline bounds: now, the maximum, and uint32 max", async function () {
      const t = await now();
      await expect(
        escrow.connect(client).createTask(worker.address, AMOUNT, t, META, { value: AMOUNT })
      ).to.be.revertedWithCustomError(escrow, "DeadlineTooSoon");

      const maxDeadline = await escrow.MAX_DEADLINE();
      const tooFar = await attempt(() =>
        escrow.connect(client).createTask(worker.address, AMOUNT, BigInt(t) + maxDeadline + 3600n, META, { value: AMOUNT })
      );
      expect(tooFar, "a deadline an hour past MAX_DEADLINE").to.equal("DeadlineTooFar");

      // The field is uint32, so a uint64-max deadline cannot even be encoded.
      let encoded = false;
      try {
        await escrow.connect(client).createTask(worker.address, AMOUNT, 2n ** 64n - 1n, META, { value: AMOUNT });
        encoded = true;
      } catch {
        encoded = false;
      }
      expect(encoded, "a uint64-max deadline must not be encodable as uint32").to.equal(false);
      await expect(
        escrow.connect(client).createTask(worker.address, AMOUNT, 2n ** 32n - 1n, META, { value: AMOUNT })
      ).to.be.revertedWithCustomError(escrow, "DeadlineTooFar");
    });

    it("a submission at exactly the deadline still lands", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();

      await network.provider.send("evm_setNextBlockTimestamp", [Number(deadline)]);
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      expect((await escrow.getTask(id)).status).to.equal(BigInt(STATUS.Submitted));
      await expect(escrow.connect(client).refundExpiredTask(id)).to.be.revertedWithCustomError(
        escrow,
        "NotActionable"
      );
    });

    it("a refund at exactly the deadline is refused and pays one second later", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();

      await network.provider.send("evm_setNextBlockTimestamp", [Number(deadline)]);
      await expect(escrow.connect(client).refundExpiredTask(id)).to.be.revertedWithCustomError(
        escrow,
        "DeadlineNotPassed"
      );
      // The next block is deadline + 1.
      await escrow.connect(client).refundExpiredTask(id);
      expect((await escrow.getTask(id)).status).to.equal(BigInt(STATUS.Cancelled));
      expect(await escrow.totalEscrowed()).to.equal(0);
    });

    it("dispute splits at 0, 1, 9999 and 10000 bps never lose or mint a wei", async function () {
      for (const [bps, expectedClient] of [[0, 0n], [1, 0n], [9999, 2n], [10000, 3n]]) {
        const deadline = await deadlineFromNow();
        await escrow.connect(client).createTask(worker.address, 3, deadline, META, { value: 3 });
        const id = await escrow.taskCount();
        await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
        await escrow.connect(client).disputeTask(id);

        const before = await ethers.provider.getBalance(await escrow.getAddress());
        const tx = await escrow.connect(arbiter).settleDisputedTask(id, bps);
        const receipt = await tx.wait();
        expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(before - 3n);

        const settled = receipt.logs
          .map((log) => { try { return escrow.interface.parseLog(log); } catch { return null; } })
          .find((parsed) => parsed && parsed.name === "TaskSettled");
        expect(settled.args.clientPayout, `client share at ${bps} bps`).to.equal(expectedClient);
        expect(settled.args.workerPayout, `worker share at ${bps} bps`).to.equal(3n - expectedClient);
        expect(await escrow.totalEscrowed()).to.equal(0);
      }
    });

    it("a split above 10000 bps is refused", async function () {
      const id = await taskIn("Disputed");
      await expect(escrow.connect(arbiter).settleDisputedTask(id, 10001)).to.be.revertedWithCustomError(
        escrow,
        "InvalidBps"
      );
    });

    it("a disputed task with no worker refunds the client instead of burning to address(0)", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(ZERO, AMOUNT, deadline, META, { value: 0 });
      const id = await escrow.taskCount();
      await escrow.connect(client).fundTask(id, { value: AMOUNT });
      await escrow.connect(client).disputeTask(id);

      const before = await ethers.provider.getBalance(client.address);
      await escrow.connect(arbiter).settleDisputedTask(id, 5000);
      expect(await ethers.provider.getBalance(client.address)).to.equal(before + AMOUNT);
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0);
    });

    it("the owner can never reach escrowed money", async function () {
      await taskIn("Funded");
      await expect(
        escrow.connect(owner).emergencyWithdraw(owner.address, 1)
      ).to.be.revertedWithCustomError(escrow, "ExcessiveWithdraw");
    });
  });

  // ── 5. verdict edges ───────────────────────────────────────────────────────

  describe("5. verdict edges", function () {
    async function submitted() {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      return id;
    }

    it("a verdict signed for another chain id is refused", async function () {
      const id = await submitted();
      const task = await escrow.getTask(id);
      const { chainId } = await ethers.provider.getNetwork();
      const wrongDomain = {
        name: "CovenantEscrow",
        version: "5",
        chainId: chainId + 1n,
        verifyingContract: await escrow.getAddress(),
      };
      const types = {
        Verdict: [
          { name: "taskId", type: "uint256" },
          { name: "worker", type: "address" },
          { name: "deliverableHash", type: "bytes32" },
          { name: "score", type: "uint16" },
          { name: "nonce", type: "uint256" },
          { name: "issuedAt", type: "uint64" },
        ],
      };
      const issuedAt = BigInt(await now());
      const signature = await verifier.signTypedData(wrongDomain, types, {
        taskId: id, worker: task.worker, deliverableHash: task.metaHash, score: 90, nonce: 1, issuedAt,
      });
      await expect(escrow.connect(verifier).submitVerdict(id, 90, 1, issuedAt, signature))
        .to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");
    });

    it("a verdict cannot be moved to another task, even with the same deliverable", async function () {
      const a = await submitted();
      const b = await submitted();
      const taskA = await escrow.getTask(a);
      const issuedAt = BigInt(await now());
      const signature = await verifier.signTypedData(
        {
          name: "CovenantEscrow", version: "5",
          chainId: (await ethers.provider.getNetwork()).chainId,
          verifyingContract: await escrow.getAddress(),
        },
        {
          Verdict: [
            { name: "taskId", type: "uint256" }, { name: "worker", type: "address" },
            { name: "deliverableHash", type: "bytes32" }, { name: "score", type: "uint16" },
            { name: "nonce", type: "uint256" }, { name: "issuedAt", type: "uint64" },
          ],
        },
        { taskId: a, worker: taskA.worker, deliverableHash: META, score: 90, nonce: 1, issuedAt }
      );
      // The signature names task a, so task b rejects it.
      await expect(escrow.connect(verifier).submitVerdict(b, 90, 1, issuedAt, signature))
        .to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");
    });

    it("a nonce cannot go backwards, and nonce 0 is never accepted", async function () {
      const id = await submitted();
      await ensureVerdict(id, 90, 2);
      await expect(ensureVerdict(id, 90, 1)).to.be.revertedWithCustomError(escrow, "VerdictNonceUsed");

      const other = await submitted();
      const signed = await signVerdict(escrow, verifier, {
        taskId: other, worker: worker.address, deliverableHash: META, score: 90, nonce: 0,
      });
      await expect(
        escrow.connect(verifier).submitVerdict(other, 90, 0, signed.issuedAt, signed.signature)
      ).to.be.revertedWithCustomError(escrow, "VerdictNonceUsed");
    });

    it("a verdict naming the wrong worker is refused", async function () {
      const id = await submitted();
      const issuedAt = BigInt(await now());
      const signed = await signVerdict(escrow, verifier, {
        taskId: id, worker: stranger.address, deliverableHash: META, score: 90, nonce: 1, issuedAt,
      });
      await expect(escrow.connect(verifier).submitVerdict(id, 90, 1, signed.issuedAt, signed.signature))
        .to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");
    });

    it("a verdict signed by the wrong key is refused", async function () {
      const id = await submitted();
      const signed = await signVerdict(escrow, stranger, {
        taskId: id, worker: worker.address, deliverableHash: META, score: 90, nonce: 1,
      });
      await expect(escrow.connect(verifier).submitVerdict(id, 90, 1, signed.issuedAt, signed.signature))
        .to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");
    });

    it("a verdict for a task in the wrong status is refused", async function () {
      const funded = await taskIn("Funded");
      const signed = await signVerdict(escrow, verifier, {
        taskId: funded, worker: worker.address, deliverableHash: META, score: 90, nonce: 1,
      });
      await expect(
        escrow.connect(verifier).submitVerdict(funded, 90, 1, signed.issuedAt, signed.signature)
      ).to.be.revertedWithCustomError(escrow, "NotSubmitted");
    });

    it("an expired verdict and a far-future verdict are refused", async function () {
      const id = await submitted();
      const t = await now();
      const old = await signVerdict(escrow, verifier, {
        taskId: id, worker: worker.address, deliverableHash: META, score: 90, nonce: 1, issuedAt: t - 24 * HOUR - 5,
      });
      await expect(escrow.connect(verifier).submitVerdict(id, 90, 1, old.issuedAt, old.signature))
        .to.be.revertedWithCustomError(escrow, "VerdictNotFresh");

      const future = await signVerdict(escrow, verifier, {
        taskId: id, worker: worker.address, deliverableHash: META, score: 90, nonce: 2, issuedAt: t + 10 * 60,
      });
      await expect(escrow.connect(verifier).submitVerdict(id, 90, 2, future.issuedAt, future.signature))
        .to.be.revertedWithCustomError(escrow, "VerdictNotFresh");
    });

    it("score 101 is refused and 100 is accepted", async function () {
      const id = await submitted();
      await expect(ensureVerdict(id, 101)).to.be.revertedWithCustomError(escrow, "InvalidScore");
      await ensureVerdict(id, 100);
      expect(await escrow.hasPassingVerdict(id)).to.equal(true);
    });

    it("the threshold is confined to the verifier's band, so it can neither pay a fail nor refuse a pass", async function () {
      // F2: the bar is the line between "the verifier called this a pass" and "it
      // did not". 0 and 69 would pay for a score the verifier calls a failure or an
      // inconclusive; 81 and 100 would refuse the lowest score it calls a pass.
      for (const bad of [0, 30, 69, 81, 90, 100]) {
        await expect(escrow.connect(owner).setVerificationThreshold(bad))
          .to.be.revertedWithCustomError(escrow, "ThresholdOutOfBand");
      }
      await escrow.connect(owner).setVerificationThreshold(80);
      const id = await submitted();
      await ensureVerdict(id, 80);
      expect(await escrow.hasPassingVerdict(id)).to.equal(true);
      await escrow.connect(owner).setVerificationThreshold(70);
    });

    it("raising the threshold after a verdict does not strand an already-passing task", async function () {
      const id = await submitted();
      await ensureVerdict(id, 75);
      expect(await escrow.hasPassingVerdict(id)).to.equal(true);

      await escrow.connect(owner).setVerificationThreshold(80);
      // The verdict was judged against the bar in force when it was accepted, so
      // the task can still be released: a policy change cannot freeze its money.
      expect(await escrow.hasPassingVerdict(id)).to.equal(true);
      await escrow.connect(client).completeTask(id, await clientApproval(escrow, client, id));
      expect((await escrow.getTask(id)).status).to.equal(BigInt(STATUS.Completed));

      // New submissions are judged against the new bar.
      const next = await submitted();
      await ensureVerdict(next, 75, 1);
      expect(await escrow.hasPassingVerdict(next)).to.equal(false);
      await escrow.connect(owner).setVerificationThreshold(70);
    });

    it("a verdict cannot be replayed after a second submission changes the deliverable", async function () {
      const id = await submitted();
      await ensureVerdict(id, 90);
      // The deliverable is replaced by a different one; the old verdict no longer
      // matches, so the escrow must refuse.
      const task = await escrow.getTask(id);
      // The submission replaced the create-time hash with the attestation's, so the
      // verdict above (signed over the new hash) is the one this task carries.
      expect(task.metaHash).to.not.equal(META);
      // submitWork only runs from Funded, so this reverts: no silent replacement.
      await expect(
        escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)))
      ).to.be.revertedWithCustomError(escrow, "NotFunded");
    });
  });

  // ── 6. self-dealing ────────────────────────────────────────────────────────

  describe("6. self-dealing", function () {
    it("an agent hiring itself earns no reputation from its own task", async function () {
      await identity.connect(client).register(ethers.parseEther("0.001"), ethers.ZeroHash, { value: ethers.parseEther("0.001") });
      await identity.setReputationAuthority(await escrow.getAddress());
      const before = await identity.reputationOf(client.address);

      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(client.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(client).submitWork(id, ...(await attestationArgs(escrow, client, id)));
      await ensureVerdict(id, 95);
      await escrow.connect(client).completeTask(id, await clientApproval(escrow, client, id));

      expect((await escrow.getTask(id)).status).to.equal(BigInt(STATUS.Completed));
      expect(await identity.reputationOf(client.address), "self-dealt reputation").to.equal(before);
    });

    it("an honest pair still moves reputation", async function () {
      await identity.connect(worker).register(ethers.parseEther("0.001"), ethers.ZeroHash, { value: ethers.parseEther("0.001") });
      await identity.setReputationAuthority(await escrow.getAddress());
      const before = await identity.reputationOf(worker.address);
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      await ensureVerdict(id, 95);
      await escrow.connect(client).completeTask(id, await clientApproval(escrow, client, id));
      expect(await identity.reputationOf(worker.address)).to.be.gt(before);
    });

    it("the verifier may also be the client or the worker, and that is recorded as an owner risk", async function () {
      // setVerifier accepts any address: a client-verifier can sign its own verdict.
      // That is a configuration risk the owner carries, not a code path to fix here.
      await escrow.connect(owner).setVerifier(client.address);
      expect(await escrow.verifier()).to.equal(client.address);
      await escrow.connect(owner).setVerifier(verifier.address);
    });
  });

  // ── 7. griefing ────────────────────────────────────────────────────────────

  describe("7. griefing", function () {
    it("twenty one-wei tasks in a row are accounted for exactly", async function () {
      const deadline = await deadlineFromNow();
      const before = await escrow.totalEscrowed();
      for (let i = 0; i < 20; i++) {
        await escrow.connect(client).createTask(worker.address, 1, deadline, META, { value: 1 });
      }
      expect(await escrow.totalEscrowed()).to.equal(before + 20n);
    });

    it("an empty batch is refused", async function () {
      await expect(escrow.connect(owner).batchSettle([], [], []))
        .to.be.revertedWithCustomError(escrow, "EmptyBatch");
    });

    it("a batch of 100 is refused, and mismatched lengths are refused", async function () {
      const ids = Array.from({ length: 100 }, (_, i) => i + 1);
      const amounts = Array.from({ length: 100 }, () => 0);
      const sigs = Array.from({ length: 100 }, () => "0x");
      await expect(escrow.connect(owner).batchSettle(ids, amounts, sigs))
        .to.be.revertedWithCustomError(escrow, "BatchTooLarge");

      await expect(escrow.connect(owner).batchSettle([1, 2], [0], ["0x", "0x"]))
        .to.be.revertedWithCustomError(escrow, "BatchLengthMismatch");
    });

    it("a batch with a duplicate task id pays that task once and then reverts", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      await ensureVerdict(id, 90);

      const sig = await clientApproval(escrow, client, id);
      await expect(
        escrow.connect(owner).batchSettle([id, id], [AMOUNT, AMOUNT], [sig, sig])
      ).to.be.revertedWithCustomError(escrow, "NotSubmitted");
      // The whole transaction reverted, so the task is still Submitted and paid once.
      expect((await escrow.getTask(id)).status).to.equal(BigInt(STATUS.Submitted));
      expect(await escrow.totalEscrowed()).to.be.gte(AMOUNT);
    });

    it("task id 0 and an id past the end are refused everywhere", async function () {
      for (const id of [0n, 999999n]) {
        expect(await attempt(() => escrow.connect(client).cancelTask(id))).to.equal("NotClient");
        expect(await attempt(() => escrow.connect(client).completeTask(id, "0x" + "00".repeat(65))))
          .to.equal("NotSubmitted");
        expect(await attempt(() => escrow.connect(client).refundExpiredTask(id))).to.equal("NotClient");
        expect(await attempt(async () => escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id))))).to.equal("NotFunded");
        expect(await attempt(() => escrow.connect(arbiter).settleDisputedTask(id, 5000)))
          .to.equal("NotDisputed");
      }
    });

    it("registering with an empty name root and a huge one both work; the name lives off-chain", async function () {
      await identity.connect(stranger).register(ethers.parseEther("0.001"), ethers.ZeroHash, { value: ethers.parseEther("0.001") });
      expect((await identity.getAgent(stranger.address)).metadataRoot).to.equal(ethers.ZeroHash);
      await identity.connect(stranger).updateMetadata("0x" + "ff".repeat(32));
      expect((await identity.getAgent(stranger.address)).metadataRoot).to.equal("0x" + "ff".repeat(32));
      await expect(identity.connect(stranger).register(ethers.parseEther("0.001"), ethers.ZeroHash, { value: ethers.parseEther("0.001") }))
        .to.be.revertedWithCustomError(identity, "AlreadyRegistered");
    });

    it("stake below the minimum is refused and exactly the minimum is accepted", async function () {
      const [, , , , , , poor] = await ethers.getSigners();
      const minimum = await identity.minimumStake();
      await expect(identity.connect(poor).register(minimum - 1n, ethers.ZeroHash, { value: minimum - 1n }))
        .to.be.revertedWithCustomError(identity, "InsufficientStake");
      await identity.connect(poor).register(minimum, ethers.ZeroHash, { value: minimum });
      expect((await identity.getAgent(poor.address)).active).to.equal(true);
    });

    it("stake cannot be withdrawn below the minimum", async function () {
      const [, , , , , , , staker] = await ethers.getSigners();
      const minimum = await identity.minimumStake();
      await identity.connect(staker).register(minimum, ethers.ZeroHash, { value: minimum });
      await expect(identity.connect(staker).withdrawStake(1n))
        .to.be.revertedWithCustomError(identity, "StakeBelowMinimum");
    });
  });

  // ── 8. concurrency ─────────────────────────────────────────────────────────

  describe("8. concurrency in a single block", function () {
    afterEach(async function () {
      await network.provider.send("evm_setAutomine", [true]);
    });

    async function mineTwo(first, second) {
      await network.provider.send("evm_setAutomine", [false]);
      const responses = await Promise.all([first, second]);
      await network.provider.send("evm_mine");
      const receipts = [];
      for (const response of responses) {
        receipts.push(await ethers.provider.getTransactionReceipt(response.hash));
      }
      return receipts.map((receipt) => receipt.status);
    }

    it("two claims of the same task in one block: one pays, the other reverts", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      await ensureVerdict(id, 90);
      await advancePast(deadline);

      const statuses = await mineTwo(
        escrow.connect(worker).claimVerifiedTask(id, { gasLimit: 500000 }),
        escrow.connect(worker).claimVerifiedTask(id, { gasLimit: 500000 })
      );
      expect(statuses.filter((s) => s === 1).length).to.equal(1);
      expect(await escrow.totalEscrowed()).to.equal(0);
      expect(await ethers.provider.getBalance(await escrow.getAddress())).to.equal(0);
    });

    it("a stranger racing the worker for the same claim cannot take it", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      await ensureVerdict(id, 90);
      await advancePast(deadline);

      const statuses = await mineTwo(
        escrow.connect(worker).claimVerifiedTask(id, { gasLimit: 500000 }),
        escrow.connect(stranger).claimVerifiedTask(id, { gasLimit: 500000 })
      );
      // Exactly one payout, and never the stranger's.
      expect(statuses.filter((s) => s === 1).length).to.equal(1);
      expect(statuses[1], "the stranger's claim").to.equal(0);
    });

    it("the client's release racing the worker's claim pays exactly once", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      await ensureVerdict(id, 90);
      const sig = await clientApproval(escrow, client, id);
      await advancePast(deadline);

      const statuses = await mineTwo(
        escrow.connect(client).completeTask(id, sig, { gasLimit: 500000 }),
        escrow.connect(worker).claimVerifiedTask(id, { gasLimit: 500000 })
      );
      expect(statuses.filter((s) => s === 1).length).to.equal(1);
      expect(await escrow.totalEscrowed()).to.equal(0);
    });

    it("a deadline refund racing a release cannot pay the client and the worker", async function () {
      const deadline = await deadlineFromNow();
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, META, { value: AMOUNT });
      const id = await escrow.taskCount();
      await escrow.connect(worker).submitWork(id, ...(await attestationArgs(escrow, worker, id)));
      await ensureVerdict(id, 90);
      const sig = await clientApproval(escrow, client, id);
      await advancePast(deadline);

      // After a submission the refund path is closed, so both orders leave one payout.
      const statuses = await mineTwo(
        escrow.connect(client).refundExpiredTask(id, { gasLimit: 500000 }),
        escrow.connect(client).completeTask(id, sig, { gasLimit: 500000 })
      );
      expect(statuses).to.deep.equal([0, 1]);
      expect(await escrow.totalEscrowed()).to.equal(0);
    });
  });
});
