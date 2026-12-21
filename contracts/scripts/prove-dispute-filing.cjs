/**
 * Chain proof for the one-call dispute (S1).
 *
 * corven_task action 'dispute' now does what a user means by "dispute": it freezes
 * the escrow AND files with the arbiter, in that order. This script runs the same
 * two calls on a local chain, in the same order, and prints every hash, so the
 * sequence the tool performs is provable without the tool's wallet.
 *
 * It also shows the half-done state the tool now reports rather than hides: a task
 * frozen by the escrow alone, with the arbitration contract's disputeCount
 * unchanged and no dispute pointing at it.
 *
 * Run: npx hardhat run scripts/prove-dispute-filing.cjs
 */
const { ethers, upgrades, network } = require("hardhat");
const { attestationArgs } = require("../test/helpers/attestation.cjs");

const HOUR = 60 * 60;
const AMOUNT = ethers.parseEther("0.5");
const EVIDENCE = ethers.keccak256(ethers.toUtf8Bytes("deliverable disagreement, bundle at ipfs://bafy.../evidence.json"));

function out(tag, ...rest) {
  console.log([tag, ...rest].join("\t"));
}

async function hash(p) {
  const tx = await p;
  const rc = await tx.wait();
  return rc.hash;
}

async function main() {
  const [owner, client, worker, verifier, arbiter] = await ethers.getSigners();

  const Identity = await ethers.getContractFactory("CovenantIdentity");
  const identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });
  const Escrow = await ethers.getContractFactory("CovenantEscrow");
  const escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
  const Arbitration = await ethers.getContractFactory("CovenantArbitration");
  const arbitration = await upgrades.deployProxy(Arbitration, [await escrow.getAddress(), arbiter.address], { kind: "uups" });
  await hash(escrow.setVerifier(verifier.address));
  await hash(escrow.setAuthorizedArbitration(await arbitration.getAddress()));
  out("DEPLOY", "escrow", await escrow.getAddress(), "arbitration", await arbitration.getAddress());

  const now = async () => (await ethers.provider.getBlock("latest")).timestamp;

  async function submitted() {
    await hash(
      escrow.connect(client).createTask(worker.address, AMOUNT, (await now()) + 2 * HOUR, ethers.ZeroHash, { value: AMOUNT })
    );
    const taskId = await escrow.taskCount();
    await escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId)));
    return taskId;
  }

  out("", "== what the tool does: freeze, then file ==");
  const taskId = await submitted();
  const freeze = await hash(escrow.connect(client).disputeTask(taskId));
  out("TX", "CovenantEscrow.disputeTask", freeze, `taskId=${taskId}`, `status=${(await escrow.getTask(taskId)).status}`);
  out("STATE", "disputes before filing", String(await arbitration.disputeCount()));
  const file = await hash(arbitration.connect(client).createDispute(taskId, EVIDENCE));
  const disputeId = await arbitration.disputeCount();
  out("TX", "CovenantArbitration.createDispute", file, `evidenceHash=${EVIDENCE}`, `disputeId=${disputeId}`);
  const d = await arbitration.getDispute(disputeId);
  out("STATE", "dispute", `taskId=${d.taskId}`, `disputant=${d.disputant}`, `ruling=${d.ruling}`, "resolvable by the arbiter");

  out("", "== the half-done state the tool now reports instead of hiding ==");
  const orphan = await submitted();
  const orphanFreeze = await hash(escrow.connect(client).disputeTask(orphan));
  out("TX", "CovenantEscrow.disputeTask (no filing)", orphanFreeze, `taskId=${orphan}`);
  out("STATE", "disputes after the freeze alone", String(await arbitration.disputeCount()), "(unchanged: the arbiter has nothing)");
  out("STATE", "orphan task status", String((await escrow.getTask(orphan)).status), "Disputed, no dispute id");
  await network.provider.send("evm_increaseTime", [15 * 24 * HOUR]);
  await network.provider.send("evm_mine", []);
  out("STATE", "after 15 days", "void window passed; the escrow is still locked until the owner settles it");

  out("", "done");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
