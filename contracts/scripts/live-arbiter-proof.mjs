/**
 * The live R1 proof on Base Sepolia, against the upgraded arbitration proxy.
 *
 * A rogue ruling that gives the worker everything, a challenge that freezes it,
 * the Safe reversing it on appeal, and the arbiter's bond paying the challenger.
 * The payout leg is time-locked by the contract's ruling delay, so this script
 * stops at the point the chain allows and reports the gate it hits.
 */
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import Safe from "@safe-global/protocol-kit";

const RPC = "https://sepolia.base.org";
const SAFE = "0xfC321C45B9705F87e4079C9F40c6D0122A2E20CF";
const ESCROW = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
const ARB = "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e";
const key = (n) => readFileSync(`/tmp/keys/${n}.key`, "utf8").trim();
const link = (h) => `https://sepolia.basescan.org/tx/${h}`;
const eth = (v) => ethers.formatEther(v);

const provider = new ethers.JsonRpcProvider(RPC);
const s1 = new ethers.Wallet(key("s1"), provider);
const s2 = new ethers.Wallet(key("s2"), provider);
const deployer = new ethers.Wallet(key("deployer"), provider);
const arbiter = new ethers.Wallet(key("arbiter"), provider);

const ESCROW_ABI = [
  "function createTask(address,uint128,uint32,bytes32) payable returns (uint256)",
  // The two-argument submitWork reverts AttestationRequired on the upgraded
  // escrow: a submission carries a worker-signed attestation now. Components are
  // named so the helper's struct object encodes by name rather than position.
  {
    type: "function",
    name: "submitWork",
    stateMutability: "nonpayable",
    inputs: [
      { name: "taskId", type: "uint256" },
      {
        name: "att",
        type: "tuple",
        components: [
          { name: "version", type: "uint8" },
          { name: "taskId", type: "uint256" },
          { name: "chainId", type: "uint256" },
          { name: "escrow", type: "address" },
          { name: "worker", type: "address" },
          { name: "commit", type: "bytes20" },
          { name: "repoHash", type: "bytes32" },
          { name: "pathHash", type: "bytes32" },
          { name: "artifactHash", type: "bytes32" },
          { name: "keyFingerprint", type: "bytes32" },
          { name: "keyScheme", type: "uint8" },
          { name: "issuedAt", type: "uint64" },
        ],
      },
      { name: "repoUrl", type: "string" },
      { name: "path", type: "string" },
      { name: "keyMaterial", type: "bytes" },
      { name: "workerSignature", type: "bytes" },
    ],
    outputs: [],
  },
  "function taskCount() view returns (uint256)",
  "function getTask(uint256) view returns (address,address,uint128,uint32,uint8,uint8,bytes32)",
  "function verifier() view returns (address)",
];
const ARB_ABI = [
  "function postArbiterBond() payable",
  "function arbiterBond() view returns (uint256)",
  "function createDispute(uint256,bytes32)",
  "function disputeCount() view returns (uint256)",
  "function submitRuling(uint256,uint8,uint16,bytes)",
  "function challengeRuling(uint256) payable",
  "function settleDispute(uint256)",
  "function resolveAppeal(uint256,uint16)",
  "function finalClientBps(uint256) view returns (uint16)",
  "function challengeOpen(uint256) view returns (bool)",
  "function arbiterBondByDispute(uint256) view returns (uint256)",
];

const escrowC = new ethers.Contract(ESCROW, ESCROW_ABI, s1);
const escrowW = new ethers.Contract(ESCROW, ESCROW_ABI, deployer);
const arbC = new ethers.Contract(ARB, ARB_ABI, s1);
const arbA = new ethers.Contract(ARB, ARB_ABI, arbiter);

const out = [];
const log = (k, v) => { out.push(`${k}\t${v}`); console.log(`${k}\t${v}`); };
async function expectRevert(fn, label) {
  try { const tx = await fn(); await tx.wait(); log(label, "UNEXPECTED SUCCESS"); }
  catch (e) { log(label, (e.shortMessage || e.message || "").slice(0, 110)); }
}

async function main() {
  for (const [n, w] of [["signer1", s1], ["deployer", deployer], ["arbiter", arbiter]]) {
    log(`balance.${n}`, `${w.address} ${eth(await provider.getBalance(w.address))}`);
  }

  // 1. The arbiter puts its bond at risk, once.
  if ((await arbC.arbiterBond()) < ethers.parseEther("0.0005")) {
    const bondTx = await arbA.postArbiterBond({ value: ethers.parseEther("0.0005") });
    await bondTx.wait();
    log("1 arbiter.postArbiterBond(0.0005)", `${bondTx.hash} ${link(bondTx.hash)}`);
  } else {
    log("1 arbiter bond already posted", eth(await arbC.arbiterBond()));
  }
  log("1 arbiterBond", eth(await arbC.arbiterBond()));

  // 2. A real task, funded by signer 1, worked by the deployer.
  //
  // The worker must not be the escrow's verifier. Nothing in the escrow refuses a
  // verdict on a task the verifier itself submitted, so a run with one key would
  // prove the mechanics and demonstrate that hole at the same time.
  const verifierAddress = await escrowC.verifier();
  if (verifierAddress.toLowerCase() === deployer.address.toLowerCase()) {
    throw new Error(
      `the worker (${deployer.address}) is the escrow's verifier; register a separate worker key and fund it instead`
    );
  }
  log("2 worker is not the verifier", `${deployer.address} vs ${verifierAddress}`);

  const now = (await provider.getBlock("latest")).timestamp;
  const amount = ethers.parseEther("0.0001");
  const createTx = await escrowC.createTask(deployer.address, amount, now + 7200, ethers.id("live-proof"), { value: amount });
  await createTx.wait();
  const taskId = await escrowC.taskCount();
  log("2 escrow.createTask(0.0001)", `task ${taskId} ${createTx.hash} ${link(createTx.hash)}`);

  // The attestation helper reads the chain through proof/lib/chain.mjs, which takes
  // its RPC from PROOF_RPC_URL at import time. Point it at Base Sepolia before the
  // dynamic import so the domain it signs is this chain's, not a local node's.
  process.env.PROOF_RPC_URL = RPC;
  const { attestationArgs } = await import("../../proof/lib/attestation.mjs");
  const attestation = await attestationArgs(escrowW, deployer, taskId, {
    repoUrl: "https://github.com/Varun-ai07/COVENANT",
    seed: "live-proof",
  });
  const workTx = await escrowW.submitWork(taskId, ...attestation);
  await workTx.wait();
  log("3 escrow.submitWork(attestation)", `${workTx.hash} ${link(workTx.hash)}`);
  const submitted = await escrowC.getTask(taskId);
  log("3 task metaHash", `${submitted[6]} status ${submitted[4]}`);

  const dispTx = await arbC.createDispute(taskId, ethers.id("live-evidence"));
  await dispTx.wait();
  const disputeId = await arbC.disputeCount();
  log("4 arbitration.createDispute", `dispute ${disputeId} ${dispTx.hash} ${link(dispTx.hash)}`);

  // 5. The rogue ruling: everything to the worker.
  const chainId = Number((await provider.getNetwork()).chainId);
  const msg = ethers.solidityPackedKeccak256(
    ["uint256", "uint8", "uint16", "uint256", "address"],
    [disputeId, 2, 0, chainId, ARB]
  );
  const sig = await arbiter.signMessage(ethers.getBytes(msg));
  const ruleTx = await arbA.submitRuling(disputeId, 2, 0, sig);
  await ruleTx.wait();
  log("5 arbitration.submitRuling(WorkerWins, all to worker)", `${ruleTx.hash} ${link(ruleTx.hash)}`);
  log("5 arbiterBondByDispute", eth(await arbC.arbiterBondByDispute(disputeId)));

  // 6. It does not pay.
  await expectRevert(() => arbC.settleDispute(disputeId), "6 settleDispute before the delay");

  // 7. The client freezes it with a matching bond.
  const chTx = await arbC.challengeRuling(disputeId, { value: ethers.parseEther("0.0005") });
  await chTx.wait();
  log("7 client.challengeRuling(0.0005)", `${chTx.hash} ${link(chTx.hash)}`);
  log("7 challengeOpen", String(await arbC.challengeOpen(disputeId)));
  await expectRevert(() => arbC.settleDispute(disputeId), "7 settleDispute while a challenge is open");

  // 8. The Safe, as the appeal court, reverses the ruling.
  const iface = new ethers.Interface(ARB_ABI);
  const calls = [{ to: ARB, value: "0", data: iface.encodeFunctionData("resolveAppeal", [disputeId, 10000]) }];
  const safe1 = await Safe.init({ provider: RPC, signer: s1.privateKey, safeAddress: SAFE });
  let stx = await safe1.createTransaction({ transactions: calls });
  stx = await safe1.signTransaction(stx);
  const safe2 = await Safe.init({ provider: RPC, signer: s2.privateKey, safeAddress: SAFE });
  stx = await safe2.signTransaction(stx);
  const res = await safe1.executeTransaction(stx);
  const rc = await res.transactionResponse.wait();
  log("8 Safe.resolveAppeal(disputeId, 10000)", `gas ${rc.gasUsed} status ${rc.status}`);
  log("8 finalClientBps", String(await arbC.finalClientBps(disputeId)));
  log("8 arbiterBond after the slash", eth(await arbC.arbiterBond()));

  // 9. The payout is still time-locked, now by the post-appeal clock.
  await expectRevert(() => arbC.settleDispute(disputeId), "9 settleDispute after the appeal, before the delay");

  console.log("\nSUMMARY");
  for (const line of out) console.log(line);
}

main().catch((e) => { console.error("FAILED:", e.shortMessage || e.message || e); process.exitCode = 1; });
