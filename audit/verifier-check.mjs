/**
 * The verifier path: score a real tree, sign an EIP-712 verdict with the escrow's
 * verifier key, submit it, and let the client release. This is the money gate, so
 * it runs on every pass, and it uses the same scoring engine the service uses.
 */
import { ethers } from "ethers";
import { wallet, verifierWallet, provider } from "./lib/signers.mjs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
let pass = 0, fail = 0;
const check = (ok, name, expected, actual) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}\t${name}\t${expected}\t${actual}`);
};
const link = (hash) => process.env.COVENANT_CHAIN_ID === "84532" ? `https://sepolia.basescan.org/tx/${hash}` : hash;

const escrowAddr = process.env.PROOF_ESCROW;
const identityAddr = process.env.PROOF_IDENTITY;
const client = wallet(1);
const worker = wallet(2);
const verifier = verifierWallet();
const p = provider();

const escrow = new ethers.Contract(escrowAddr, [
  "function createTask(address,uint128,uint32,bytes32) payable returns (uint256)",
  // The attestation form. The legacy submitWork(uint256,bytes32) is a pure stub on
  // the deployed escrow that reverts AttestationRequired, so a bare hash no longer
  // names work: the worker signs a struct that names the commit and the tree.
  "function submitWork(uint256, tuple(uint8 version, uint256 taskId, uint256 chainId, address escrow, address worker, bytes20 commit, bytes32 repoHash, bytes32 pathHash, bytes32 artifactHash, bytes32 keyFingerprint, uint8 keyScheme, uint64 issuedAt) att, string repoUrl, string path, bytes keyMaterial, bytes workerSignature)",
  "function submitVerdict(uint256,uint16,uint256,uint64,bytes) returns (bool)",
  "function hasPassingVerdict(uint256) view returns (bool)",
  "function completeTask(uint256,bytes)",
  "function getTask(uint256) view returns (tuple(address client,address worker,uint128 amount,uint32 deadline,uint8 status,uint8 disputeCount,bytes32 metaHash))",
  "function verifier() view returns (address)",
  "function taskCount() view returns (uint256)",
  "function verdictNonce(uint256) view returns (uint256)",
], client);
const identity = new ethers.Contract(identityAddr, [
  "function isRegistered(address) view returns (bool)",
  "function register(uint96,bytes32) payable",
], client);

// The deploy wiring must point at the key we hold, or every verdict is refused.
const wired = await escrow.verifier();
check(wired.toLowerCase() === verifier.address.toLowerCase(), "the escrow verifier is the key this harness signs with", verifier.address, wired);

for (const [who, name] of [[client, "client"], [worker, "worker"]]) {
  if (!(await identity.isRegistered(who.address))) {
    const tx = await identity.connect(who).register(ethers.parseEther("0.001"), ethers.id(name), { value: ethers.parseEther("0.001") });
    const rc = await tx.wait();
    console.log(`HASH\tidentity.register(${name})\t${rc.hash}\t${link(rc.hash)}\tgas ${rc.gasUsed}`);
  }
}

const amount = ethers.parseEther("0.0005");
const deadline = Number((await p.getBlock("latest")).timestamp) + 7200;
const created = await escrow.createTask(worker.address, amount, deadline, ethers.id("spec"), { value: amount });
const rcCreate = await created.wait();
const taskId = await escrow.taskCount();
console.log(`HASH\tcreateTask\t${rcCreate.hash}\t${link(rcCreate.hash)}\tgas ${rcCreate.gasUsed}`);

const { attestationArgs } = await import("../proof/lib/attestation.mjs");
const attestation = await attestationArgs(escrow, worker, taskId, {
  repoUrl: "https://github.com/Varun-ai07/COVENANT",
  path: "",
  seed: `audit-${taskId}`,
});
// The escrow records keccak256(abi.encode(struct)) as the task's metaHash, and that
// is what a verdict has to name.
const SUBMISSION_ABI_TYPE =
  "tuple(uint8 version,uint256 taskId,uint256 chainId,address escrow,address worker,bytes20 commit,bytes32 repoHash,bytes32 pathHash,bytes32 artifactHash,bytes32 keyFingerprint,uint8 keyScheme,uint64 issuedAt)";
const deliverable = ethers.keccak256(
  ethers.AbiCoder.defaultAbiCoder().encode([SUBMISSION_ABI_TYPE], [attestation[0]])
);
const sub = await escrow.connect(worker).submitWork(taskId, ...attestation);
const rcSub = await sub.wait();
console.log(`HASH\tsubmitWork\t${rcSub.hash}\t${link(rcSub.hash)}\tgas ${rcSub.gasUsed}`);

// The client's approval exists before the verdict, so the gate can be tested
// with a signature that is genuinely valid: only the missing verdict may refuse it.
const chainId = Number((await p.getNetwork()).chainId);
const digest = ethers.solidityPackedKeccak256(["uint256", "uint256", "address"], [taskId, chainId, escrowAddr]);
const approval = await client.signMessage(ethers.getBytes(digest));

let refusedWithoutVerdict = false;
try {
  await escrow.connect(client).completeTask.staticCall(taskId, approval);
} catch {
  refusedWithoutVerdict = true;
}
check(refusedWithoutVerdict, "the escrow refuses to release on a valid client signature alone", "completeTask reverts without a verdict", refusedWithoutVerdict ? "reverted" : "it paid");

const { scoreRepository } = await import("../mcp/dist/lib/verify.js");
const result = scoreRepository(ROOT, { repoUrl: ROOT, requirements: "agent task escrow", depth: "standard" });
check(result.score >= 70 && result.verdict === "pass", "the real verifier scores this tree as a pass", ">= 70 and pass", `${result.score}/100 ${result.verdict}`);

const issuedAt = BigInt(Number((await p.getBlock("latest")).timestamp));
const nonce = BigInt(Number(await escrow.verdictNonce(taskId)) + 1);
const value = { taskId, worker: worker.address, deliverableHash: deliverable, score: result.score, nonce, issuedAt };
const signature = await verifier.signTypedData(
  { name: "CovenantEscrow", version: "5", chainId, verifyingContract: escrowAddr },
  { Verdict: [
    { name: "taskId", type: "uint256" },
    { name: "worker", type: "address" },
    { name: "deliverableHash", type: "bytes32" },
    { name: "score", type: "uint16" },
    { name: "nonce", type: "uint256" },
    { name: "issuedAt", type: "uint64" },
  ] },
  value
);
const vtx = await escrow.connect(verifier).submitVerdict(taskId, result.score, nonce, issuedAt, signature);
const rcV = await vtx.wait();
console.log(`HASH\tsubmitVerdict\t${rcV.hash}\t${link(rcV.hash)}\tgas ${rcV.gasUsed}`);
check(await escrow.hasPassingVerdict(taskId), "the verdict on chain is passing", "true", String(await escrow.hasPassingVerdict(taskId)));

const clientBefore = await p.getBalance(client.address);
const workerBefore = await p.getBalance(worker.address);
const ctx = await escrow.connect(client).completeTask(taskId, approval);
const rcC = await ctx.wait();
const clientAfter = await p.getBalance(client.address);
const workerAfter = await p.getBalance(worker.address);
console.log(`HASH\tcompleteTask\t${rcC.hash}\t${link(rcC.hash)}\tgas ${rcC.gasUsed}`);
const task = await escrow.getTask(taskId);
check(Number(task.status) === 5, "the client releases the escrow on a signed verdict", "status Completed (5)", `status ${task.status}`);
console.log(`NOTE\tclient spent ${ethers.formatEther(clientBefore - clientAfter)} ETH (task ${ethers.formatEther(amount)} plus gas)`);
console.log(`NOTE\tworker received ${ethers.formatEther(workerAfter - workerBefore)} ETH`);

console.log(`SUMMARY\t${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
