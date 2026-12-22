const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { submitAttested } = require("./helpers/attestation.cjs");

/**
 * The brief survives the submission.
 *
 * `submitWork` writes the attestation hash over `task.metaHash`, so from the
 * moment a worker submits, the escrow's storage no longer says what the client
 * asked for. Before `TaskBriefBound`, the creation value lived only in the
 * TaskCreated log of the creation block, which a verifier can reach only by
 * walking blocks backwards inside a budget it has to bound - and past that
 * budget there was no fallback at all, because the value is not in state.
 *
 * These tests pin the replacement: the commitment is re-emitted in the block
 * that carries the submission, so a verifier that already knows the submission
 * block reads the brief's hash without searching, and a task created before the
 * event existed still has its TaskCreated log as the documented fallback.
 *
 * SCOPE: this is the contract half. It proves the event carries the value the
 * task was created with and that storage is unchanged otherwise. It does not
 * deploy anything: the escrow is a UUPS proxy owned by the client's Safe, so
 * shipping this is one upgradeToAndCall that the owner signs.
 */
describe("Brief commitment — TaskBriefBound", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.01");

  /** The brief exactly as the client wrote it, hashed over its bytes. */
  const BRIEF = JSON.stringify({
    v: 1,
    summary: "A fee module with a CLI and an idempotency guarantee",
    criteria: [
      { id: "AC-1", weight: "required", kind: "symbol", text: "A function computes the fee.", check: { symbol: "compute_fee" } },
    ],
  });
  const briefHash = () => ethers.keccak256(ethers.toUtf8Bytes(BRIEF));

  let identity, escrow;
  let owner, client, worker;

  async function newTask(metaHash, who = client) {
    const now = BigInt((await ethers.provider.getBlock("latest")).timestamp);
    const tx = await escrow.connect(who).createTask(worker.address, AMOUNT, Number(now) + 24 * HOUR, metaHash, {
      value: AMOUNT,
    });
    const receipt = await tx.wait();
    const created = receipt.logs
      .map((log) => {
        try {
          return escrow.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .find((parsed) => parsed && parsed.name === "TaskCreated");
    return { taskId: created.args.taskId, receipt };
  }

  beforeEach(async function () {
    [owner, client, worker] = await ethers.getSigners();
    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });
    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
  });

  it("stores the hash of the brief's bytes as metaHash at creation", async function () {
    const { taskId } = await newTask(briefHash());
    const task = await escrow.getTask(taskId);
    expect(task.metaHash).to.equal(briefHash());
  });

  it("emits TaskBriefBound with the creation commitment, in the submission's own block", async function () {
    const { taskId } = await newTask(briefHash());
    const { attestationHash } = await submitAttested(escrow, worker, taskId);

    // The commitment is in the submission transaction itself, so a verifier that
    // has the submission block needs no block search to find it.
    const bound = await escrow.queryFilter(escrow.filters.TaskBriefBound(taskId));
    expect(bound).to.have.length(1);
    expect(bound[0].args.taskId).to.equal(taskId);
    expect(bound[0].args.briefHash).to.equal(briefHash());

    const submitted = await escrow.queryFilter(escrow.filters.TaskSubmitted(taskId));
    expect(bound[0].blockNumber).to.equal(submitted[0].blockNumber);
    expect(bound[0].transactionHash).to.equal(submitted[0].transactionHash);

    // And it is the creation value, not the attestation that replaces it.
    expect(bound[0].args.briefHash).to.not.equal(attestationHash);
  });

  it("overwrites metaHash at submission, which is why the event is needed", async function () {
    const { taskId } = await newTask(briefHash());
    const { attestationHash } = await submitAttested(escrow, worker, taskId);

    const task = await escrow.getTask(taskId);
    expect(task.metaHash).to.equal(attestationHash);
    expect(task.metaHash).to.not.equal(briefHash());
  });

  it("carries the same value TaskCreated carried, so the fallback path agrees with the event", async function () {
    const { taskId } = await newTask(briefHash());
    await submitAttested(escrow, worker, taskId);

    const created = await escrow.queryFilter(escrow.filters.TaskCreated(taskId));
    const bound = await escrow.queryFilter(escrow.filters.TaskBriefBound(taskId));
    expect(created).to.have.length(1);
    expect(bound).to.have.length(1);
    expect(bound[0].args.briefHash).to.equal(created[0].args.metaHash);
    // The fallback is a real fallback: it is the same bytes32, in an earlier
    // block, for a task whose submission the verifier can also date.
    expect(created[0].blockNumber).to.be.lessThan(bound[0].blockNumber);
  });

  it("does not emit TaskBriefBound on creation, only on submission", async function () {
    const { taskId } = await newTask(briefHash());
    expect(await escrow.queryFilter(escrow.filters.TaskBriefBound(taskId))).to.have.length(0);
    await submitAttested(escrow, worker, taskId);
    expect(await escrow.queryFilter(escrow.filters.TaskBriefBound(taskId))).to.have.length(1);
  });

  it("emits nothing for a task that is never submitted", async function () {
    const { taskId } = await newTask(briefHash());
    expect(await escrow.queryFilter(escrow.filters.TaskBriefBound(taskId))).to.have.length(0);
  });

  it("announces the commitment even when the client committed to a pointer string", async function () {
    // The tool used to hash the CID itself. That value is announced like any
    // other: the contract reports what was committed to, and whether the bytes
    // hash to it is the verifier's question, not the escrow's.
    const pointerHash = ethers.keccak256(ethers.toUtf8Bytes("ipfs://bafybrief"));
    const { taskId } = await newTask(pointerHash);
    await submitAttested(escrow, worker, taskId);
    const bound = await escrow.queryFilter(escrow.filters.TaskBriefBound(taskId));
    expect(bound[0].args.briefHash).to.equal(pointerHash);
  });

  it("adds no storage: the task's slots and the contract's layout are unchanged", async function () {
    const { taskId } = await newTask(briefHash());
    const before = await escrow.getTask(taskId);
    await submitAttested(escrow, worker, taskId);
    const after = await escrow.getTask(taskId);
    // Every field but status and metaHash is what it was: the event is the only
    // addition, so nothing about a stored task moved.
    expect(after.client).to.equal(before.client);
    expect(after.worker).to.equal(before.worker);
    expect(after.amount).to.equal(before.amount);
    expect(after.deadline).to.equal(before.deadline);
    expect(after.disputeCount).to.equal(before.disputeCount);
    expect(Number(after.status)).to.equal(3); // Submitted
  });
});
