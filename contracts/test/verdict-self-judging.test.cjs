const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { signVerdict, clientApproval } = require("./helpers/verdict.cjs");
const { attestationArgs } = require("./helpers/attestation.cjs");

/**
 * A verifier that is also a party to the task is not a verifier.
 *
 * submitVerdict used to check only that the signature recovered to `verifier`.
 * Nothing refused a verdict on a task the verifier itself had submitted, so one
 * key could submit the work and then sign the verdict that passed it, which is
 * the exact failure the verdict gate exists to prevent. The escrow now refuses a
 * verdict whose signer is the task's worker or its client.
 *
 * The check is on the recovered signer, not on msg.sender: submitting a verdict is
 * permissionless relay, so the refusal has to follow the signature.
 */
describe("Escrow — a verifier cannot judge its own work", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");

  let identity, escrow;
  let owner, client, worker, verifier, stranger;

  beforeEach(async function () {
    [owner, client, worker, verifier, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
  });

  /** A funded, submitted task. `workerSigner` submits; `clientSigner` pays. */
  async function submittedTask({ workerSigner = worker, clientSigner = client } = {}) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(clientSigner)
      .createTask(workerSigner.address, AMOUNT, now + 2 * HOUR + 120, ethers.id("deliverable"), { value: AMOUNT });
    await escrow.connect(workerSigner).submitWork(1, ...(await attestationArgs(escrow, workerSigner, 1)));
    return { taskId: 1n, deliverableHash: (await escrow.getTask(1)).metaHash };
  }

  it("refuses a verdict signed by the verifier when the verifier is the task's worker", async function () {
    // The live hole: the key that submits is the key that signs the pass.
    await escrow.setVerifier(worker.address);
    const { taskId, deliverableHash } = await submittedTask();

    const signed = await signVerdict(escrow, worker, { taskId, worker: worker.address, deliverableHash, score: 100 });

    // Relayed by a stranger, so the refusal is about who signed, not who sent.
    await expect(
      escrow.connect(stranger).submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "VerifierIsParty");

    // Nothing was recorded, so the escrow still holds no passing verdict.
    expect(await escrow.verdictNonce(taskId)).to.equal(0n);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
    expect((await escrow.getVerdict(taskId)).score).to.equal(0n);
  });

  it("refuses a verdict signed by the verifier when the verifier is the task's client", async function () {
    // The same hole from the other side: the client judges the work it bought.
    await escrow.setVerifier(client.address);
    const { taskId, deliverableHash } = await submittedTask();

    const signed = await signVerdict(escrow, client, { taskId, worker: worker.address, deliverableHash, score: 100 });

    await expect(
      escrow.connect(stranger).submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "VerifierIsParty");

    expect(await escrow.verdictNonce(taskId)).to.equal(0n);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
  });

  it("refuses the self-signed verdict even when the worker sends it itself", async function () {
    await escrow.setVerifier(worker.address);
    const { taskId, deliverableHash } = await submittedTask();

    const signed = await signVerdict(escrow, worker, { taskId, worker: worker.address, deliverableHash, score: 95 });

    await expect(
      escrow.connect(worker).submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.be.revertedWithCustomError(escrow, "VerifierIsParty");
  });

  it("still accepts a legitimate verdict from a verifier who is neither party", async function () {
    await escrow.setVerifier(verifier.address);
    const { taskId, deliverableHash } = await submittedTask();

    const signed = await signVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 97 });
    await expect(
      escrow.connect(stranger).submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature)
    ).to.emit(escrow, "VerdictSubmitted");

    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
    expect((await escrow.getVerdict(taskId)).score).to.equal(97n);

    const before = await ethers.provider.getBalance(worker.address);
    await escrow.connect(client).completeTask(taskId, await clientApproval(escrow, client, taskId));
    expect((await ethers.provider.getBalance(worker.address)) - before).to.equal(AMOUNT);
    expect((await escrow.getTask(taskId)).status).to.equal(5n); // Completed
  });

  it("keeps the self-judging refusal distinct from a bad signature", async function () {
    await escrow.setVerifier(verifier.address);
    const { taskId, deliverableHash } = await submittedTask();

    // Right shape, wrong key: the signer is not the verifier at all.
    const foreign = await signVerdict(escrow, stranger, { taskId, worker: worker.address, deliverableHash, score: 99 });
    await expect(
      escrow.connect(stranger).submitVerdict(foreign.taskId, foreign.score, foreign.nonce, foreign.issuedAt, foreign.signature)
    ).to.be.revertedWithCustomError(escrow, "InvalidVerdictSignature");

    // Right key, wrong party: the verifier is the worker. A caller can tell these
    // two apart by name, which is the point of giving the refusal its own error.
    await escrow.setVerifier(worker.address);
    const self = await signVerdict(escrow, worker, { taskId, worker: worker.address, deliverableHash, score: 99 });
    await expect(
      escrow.connect(stranger).submitVerdict(self.taskId, self.score, self.nonce, self.issuedAt, self.signature)
    ).to.be.revertedWithCustomError(escrow, "VerifierIsParty");
  });
  it("refuses a verdict that does not name its signer, the way a pre-upgrade entry reads", async function () {
    await escrow.setVerifier(verifier.address);
    const { taskId, deliverableHash } = await submittedTask();

    const signed = await signVerdict(escrow, verifier, { taskId, worker: worker.address, deliverableHash, score: 99 });
    await escrow.connect(stranger).submitVerdict(signed.taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);

    // A verdict written before VerdictRecord carried a signer reads back a zero
    // signer: same entry, same score, first word with the 20 signer bytes cleared.
    // That is exactly what the live escrow holds for the ten self-judged tasks, so
    // this is the shape the upgrade has to refuse.
    await clearVerdictSigner(await escrow.getAddress(), taskId);

    const verdict = await escrow.getVerdict(taskId);
    expect(verdict.signer).to.equal(ethers.ZeroAddress);
    expect(verdict.score).to.equal(99n); // the score survives; only the signer is gone

    expect(await escrow.hasPassingVerdict(taskId)).to.equal(false);
    await expect(
      escrow.connect(client).completeTask(taskId, await clientApproval(escrow, client, taskId))
    ).to.be.revertedWithCustomError(escrow, "NoPassingVerdict");
    expect((await escrow.getTask(taskId)).status).to.equal(3n); // still Submitted
  });
});

/**
 * Zero the `signer` field of a recorded verdict, leaving every other field alone.
 * score (1 byte) and issuedAt (8 bytes) share the first word, nonce and
 * deliverableHash take one each, and threshold (1 byte) shares the fourth with
 * signer (20 bytes) appended after it. Clearing bytes 1..20 of that fourth word is
 * exactly what an entry written before the field existed reads back as.
 */
async function clearVerdictSigner(escrowAddress, taskId) {
  const read = new ethers.Contract(
    escrowAddress,
    ["function getVerdict(uint256) view returns (tuple(uint8 score,uint64 issuedAt,uint256 nonce,bytes32 deliverableHash,uint8 threshold,address signer))"],
    ethers.provider
  );
  const v = await read.getVerdict(taskId);
  const packed = BigInt(v.score) | (BigInt(v.issuedAt) << 8n);
  for (let slot = 0; slot < 400; slot++) {
    const key = ethers.keccak256(ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "uint256"], [taskId, slot]));
    const word = BigInt(await ethers.provider.getStorage(escrowAddress, key));
    if ((word & ((1n << 72n) - 1n)) === packed) {
      const base = BigInt(key);
      const signerWord = BigInt(await ethers.provider.getStorage(escrowAddress, ethers.toBeHex(base + 3n, 32)));
      await ethers.provider.send("hardhat_setStorageAt", [
        escrowAddress,
        ethers.toBeHex(base + 3n, 32),
        ethers.toBeHex(signerWord & 0xffn, 32),
      ]);
      return;
    }
  }
  throw new Error("no verdict entry found for task " + taskId);
}
