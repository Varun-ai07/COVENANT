/**
 * Live proof for the tools and SDK methods that were unreachable before the
 * verdict gate, worker claim, dispute settlement and void window landed.
 *
 * `npm run prove` covers the product end to end; this script is the narrower
 * claim the tool audit makes: every action added for that surface is reachable
 * and works against a real chain, once each, with the transaction hash or the
 * read result printed. Nothing here is mocked.
 *
 * Prerequisites, in the same shape `npm run prove` expects:
 *   npx hardhat node                      (in contracts/, port 8545)
 *   npx hardhat run scripts/deploy-v5.cjs --network localhost
 *   node proof/tools-live.mjs
 *
 * Every check prints PASS or FAIL with its evidence. The script exits non-zero
 * when any check fails.
 */
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ethers } from "ethers";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RPC = process.env.PROOF_RPC_URL || "http://127.0.0.1:8545";
const SERVER = join(ROOT, "mcp", "dist", "index.js");

// hardhat's well-known development keys, accounts 0-3.
const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  client: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  worker: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  third: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
};

// The tracked record is the Base Sepolia deployment. A run against a local node
// has its own record, written by deploy-v5.cjs, and reading the tracked one there
// points every call at an address that has no code on that chain.
const localRecord = join(ROOT, "contracts", "v5", "deployed-addresses.localhost.json");
const recordPath =
  /127\.0\.0\.1|localhost/.test(RPC) && existsSync(localRecord)
    ? localRecord
    : join(ROOT, "contracts", "v5", "deployed-addresses.json");
const deployed = JSON.parse(readFileSync(recordPath, "utf8")).contracts;
const IDENTITY = deployed.CovenantIdentity;
const ESCROW = deployed.CovenantEscrow;
const ARB = deployed.CovenantArbitration;
const SETTLEMENT = deployed.CovenantSettlement;

// cacheTimeout -1: the MCP servers below send from the same wallets between our
// own calls, and a cached getTransactionCount produces "nonce too low".
const provider = new ethers.JsonRpcProvider(RPC, undefined, { cacheTimeout: -1 });
const wallet = (key) => new ethers.Wallet(key, provider);

function abiOf(name) {
  const artifact = join(ROOT, "contracts", "artifacts", "contracts", "v5", "core", `${name}.sol`, `${name}.json`);
  return JSON.parse(readFileSync(artifact, "utf8")).abi;
}

const identity = new ethers.Contract(IDENTITY, abiOf("CovenantIdentity"), provider);
const escrow = new ethers.Contract(ESCROW, abiOf("CovenantEscrow"), provider);
const arbitration = new ethers.Contract(ARB, abiOf("CovenantArbitration"), provider);

const owner = wallet(KEYS.owner);
const client = wallet(KEYS.client);
const worker = wallet(KEYS.worker);

const results = [];
const record = (ok, name, detail) => {
  results.push({ ok, name, detail });
  console.log(`${ok ? "PASS" : "FAIL"}\t${name}\t${detail}`);
};

async function register(signer) {
  if (await identity.isRegistered(signer.address)) return;
  const stake = ethers.parseEther("0.01");
  await (await identity.connect(signer).register(stake, ethers.id("tools-live"), { value: stake })).wait();
}

async function newTask({ from, to, eth = "0.05", meta = "tools-live" }) {
  const now = Math.max(Number((await provider.getBlock("latest")).timestamp), Math.floor(Date.now() / 1000));
  const deadline = now + 7200; // MIN_DEADLINE is one hour
  const amount = ethers.parseEther(eth);
  const metaHash = ethers.id(meta);
  await (
    await escrow.connect(from).createTask(to.address, amount, deadline, metaHash, { value: amount })
  ).wait();
  return { id: await escrow.taskCount(), metaHash };
}

async function submit(signer, id) {
  const { attestationArgs } = await import("./lib/attestation.mjs");
  const args = await attestationArgs(escrow, signer, id, { repoUrl: `https://github.com/example/deliverable-${id}` });
  await (await escrow.connect(signer).submitWork(id, ...args)).wait();
}

/** Sign the EIP-712 Verdict the escrow expects, reading the stored worker and metaHash. */
async function verdict(score, id, nonce = 1) {
  const task = await escrow.getTask(id);
  const issuedAt = Number((await provider.getBlock("latest")).timestamp);
  const domain = { name: "CovenantEscrow", version: "5", chainId: 31337, verifyingContract: ESCROW };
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
  const value = { taskId: id, worker: task.worker, deliverableHash: task.metaHash, score, nonce, issuedAt };
  return { score, nonce, issuedAt, signature: await owner.signTypedData(domain, types, value) };
}

async function recordVerdict(id, score, nonce = 1) {
  const v = await verdict(score, id, nonce);
  await (await escrow.connect(owner).submitVerdict(id, v.score, v.nonce, v.issuedAt, v.signature)).wait();
  return v;
}

async function advance(seconds) {
  await provider.send("evm_increaseTime", [seconds]);
  await provider.send("evm_mine", []);
}

/** One MCP server bound to one wallet, exactly as a client would run it. */
async function withServer(key, fn) {
  const home = mkdtempSync(join(tmpdir(), "tools-live-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, "--stdio", "--no-auto-verify"],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      BASE_SEPOLIA_RPC_URL: RPC,
      PRIVATE_KEY: key,
      COVENANT_WALLET_MODE: "autonomous",
      COVENANT_IDENTITY_ADDRESS: IDENTITY,
      COVENANT_ESCROW_ADDRESS: ESCROW,
      COVENANT_ARBITRATION_ADDRESS: ARB,
    },
    stderr: "pipe",
  });
  const client_ = new Client({ name: "tools-live", version: "1.0.0" }, { capabilities: {} });
  await client_.connect(transport);
  const call = async (name, args) => {
    const res = await client_.callTool({ name, arguments: args });
    return { isError: res.isError === true, text: (res.content || []).map((c) => c.text ?? "").join("\n") };
  };
  try {
    return await fn(call);
  } finally {
    await client_.close();
  }
}

const txOf = (text) => (text.match(/0x[0-9a-f]{64}/i) || [])[0] ?? "";

async function main() {
  await register(worker);
  await register(client);

  // --- state the actions need -------------------------------------------------
  const claimTask = await newTask({ from: client, to: worker });
  await submit(worker, claimTask.id);
  await recordVerdict(claimTask.id, 85);

  const refundTask = await newTask({ from: client, to: worker });

  const relayTask = await newTask({ from: client, to: worker });
  await submit(worker, relayTask.id);
  const relaySig = await verdict(92, relayTask.id);

  const settleTask = await newTask({ from: client, to: worker });
  await submit(worker, settleTask.id);
  await (await arbitration.connect(client).createDispute(settleTask.id, ethers.id("evidence-settle"))).wait();
  const settleDisputeId = await arbitration.disputeCount();

  const ruleTask = await newTask({ from: client, to: worker });
  await submit(worker, ruleTask.id);
  await (await arbitration.connect(client).createDispute(ruleTask.id, ethers.id("evidence-rule"))).wait();
  const ruleDisputeId = await arbitration.disputeCount();

  const voidTask = await newTask({ from: client, to: worker });
  await submit(worker, voidTask.id);
  await (await arbitration.connect(client).createDispute(voidTask.id, ethers.id("evidence-void"))).wait();
  const voidDisputeId = await arbitration.disputeCount();

  await advance(8000); // past every deadline above

  // --- the worker's own paths -------------------------------------------------
  await withServer(KEYS.worker, async (call) => {
    const r = await call("corven_task", { action: "claim", taskId: Number(claimTask.id), confirm: true });
    record(!r.isError, "corven_task claim", r.isError ? r.text.slice(0, 300) : txOf(r.text));
  });

  // --- the client's paths -----------------------------------------------------
  await withServer(KEYS.client, async (call) => {
    const refund = await call("corven_task", { action: "refund", taskId: Number(refundTask.id), confirm: true });
    record(!refund.isError, "corven_task refund", refund.isError ? refund.text.slice(0, 300) : txOf(refund.text));

    const read = await call("corven_task", { action: "verdict", taskId: Number(claimTask.id) });
    record(
      !read.isError && /Passes:\s*true/i.test(read.text) && /Threshold When Accepted:\s*70/i.test(read.text),
      "corven_task verdict",
      read.text.replace(/\s+/g, " ").slice(0, 220)
    );

    const relay = await call("corven_task", {
      action: "submit_verdict",
      taskId: Number(relayTask.id),
      score: relaySig.score,
      nonce: String(relaySig.nonce),
      issuedAt: relaySig.issuedAt,
      verifierSignature: relaySig.signature,
      confirm: true,
    });
    record(!relay.isError, "corven_task submit_verdict", relay.isError ? relay.text.slice(0, 300) : txOf(relay.text));

    const rep = await call("corven_agent", { action: "reputation" });
    record(!rep.isError, "corven_agent reputation", rep.text.replace(/\s+/g, " ").slice(0, 160));

    const unstake = await call("corven_agent", { action: "unstake", amount: "0.001", confirm: true });
    record(!unstake.isError, "corven_agent unstake", unstake.isError ? unstake.text.slice(0, 300) : txOf(unstake.text));

    const stake = await call("corven_agent", { action: "stake", amount: "0.001", confirm: true });
    record(!stake.isError, "corven_agent stake", stake.isError ? stake.text.slice(0, 300) : txOf(stake.text));
  });

  // --- the arbiter / escrow owner's paths -------------------------------------
  await withServer(KEYS.owner, async (call) => {
    const window = await call("corven_arbitration", { action: "void_window" });
    record(!window.isError && /Seconds:\s*\d+/i.test(window.text), "corven_arbitration void_window", window.text.replace(/\s+/g, " ").slice(0, 200));

    const get = await call("corven_arbitration", { action: "get", disputeId: Number(ruleDisputeId) });
    record(!get.isError && /Ruling:\s*None/i.test(get.text), "corven_arbitration get", get.text.replace(/\s+/g, " ").slice(0, 240));

    const rule = await call("corven_arbitration", { action: "rule", disputeId: Number(ruleDisputeId), ruling: 3, splitBps: 6000, confirm: true });
    record(!rule.isError, "corven_arbitration rule", rule.isError ? rule.text.slice(0, 300) : txOf(rule.text));

    const split = await call("corven_arbitration", { action: "split_bps", disputeId: Number(ruleDisputeId) });
    record(!split.isError && /Worker Split Bps:\s*6000/i.test(split.text), "corven_arbitration split_bps", split.text.replace(/\s+/g, " ").slice(0, 160));

    const settle = await call("corven_arbitration", { action: "settle", disputeId: Number(ruleDisputeId), confirm: true });
    record(!settle.isError, "corven_arbitration settle", settle.isError ? settle.text.slice(0, 300) : txOf(settle.text));

    const settleTaskCall = await call("corven_task", { action: "settle_dispute", taskId: Number(settleTask.id), clientBps: 4000, confirm: true });
    record(!settleTaskCall.isError, "corven_task settle_dispute", settleTaskCall.isError ? settleTaskCall.text.slice(0, 300) : txOf(settleTaskCall.text));

    // A live dispute must be ruled, not voided: settle the escrow task first, then
    // the arbiter may void the dispute that is left behind.
    await (await escrow.connect(owner).settleDisputedTask(voidTask.id, 5000)).wait();
    const voided = await call("corven_arbitration", { action: "void", disputeId: Number(voidDisputeId), confirm: true });
    record(!voided.isError, "corven_arbitration void", voided.isError ? voided.text.slice(0, 300) : txOf(voided.text));
  });

  // --- filing and staking as a party ------------------------------------------
  const fileTask = await newTask({ from: client, to: worker });
  await submit(worker, fileTask.id);
  await withServer(KEYS.client, async (call) => {
    const created = await call("corven_arbitration", { action: "create", taskId: Number(fileTask.id), evidenceHash: ethers.id("evidence-file"), confirm: true });
    record(!created.isError, "corven_arbitration create", created.isError ? created.text.slice(0, 300) : txOf(created.text));
    const disputeId = await arbitration.disputeCount();
    const staked = await call("corven_arbitration", { action: "stake", disputeId: Number(disputeId), amount: "0.002", confirm: true });
    record(!staked.isError, "corven_arbitration stake", staked.isError ? staked.text.slice(0, 300) : txOf(staked.text));
  });

  // --- the same surface from the TypeScript SDK -------------------------------
  const { CovenantSDK, CovenantSDKV5 } = await import(join(ROOT, "covenant-sdk", "dist", "index.mjs"));
  const viem = await import("viem");
  const chain = {
    id: 31337,
    name: "hardhat",
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [RPC] } },
  };
  const pub = viem.createPublicClient({ chain, transport: viem.http(RPC) });
  const sdkWallet = (address) => ({
    account: { address, type: "local" },
    writeContract: async (req) => {
      const data = viem.encodeFunctionData({ abi: req.abi, functionName: req.functionName, args: req.args });
      return await pub.request({
        method: "eth_sendTransaction",
        params: [{ from: address, to: req.address, data, value: req.value ? `0x${req.value.toString(16)}` : undefined }],
      });
    },
  });
  const DEPLOYED = {
    CovenantIdentity: IDENTITY,
    CovenantEscrow: ESCROW,
    CovenantArbitration: ARB,
    CovenantSettlement: SETTLEMENT,
  };
  const accounts = await pub.request({ method: "eth_accounts", params: [] });
  const asOwner = new CovenantSDK({ chainId: 31337, publicClient: pub, walletClient: sdkWallet(accounts[0]), contractAddresses: DEPLOYED });
  const asClient = new CovenantSDK({ chainId: 31337, publicClient: pub, walletClient: sdkWallet(accounts[1]), contractAddresses: DEPLOYED });
  const asWorker = new CovenantSDK({ chainId: 31337, publicClient: pub, walletClient: sdkWallet(accounts[2]), contractAddresses: DEPLOYED });
  const v5AsOwner = new CovenantSDKV5({ chainId: 31337, publicClient: pub, walletClient: sdkWallet(accounts[0]), contractAddresses: DEPLOYED });
  const v5AsClient = new CovenantSDKV5({ chainId: 31337, publicClient: pub, walletClient: sdkWallet(accounts[1]), contractAddresses: DEPLOYED });

  const sdkTx = async (name, promise) => {
    try {
      const hash = await promise;
      await pub.waitForTransactionReceipt({ hash });
      record(true, name, hash);
      return true;
    } catch (e) {
      record(false, name, String(e).slice(0, 240));
      return false;
    }
  };

  const sdkTask = await newTask({ from: client, to: worker });
  await submit(worker, sdkTask.id);
  await recordVerdict(sdkTask.id, 88);
  await advance(8000);
  await sdkTx("SDK claimVerifiedTask", asWorker.claimVerifiedTask(sdkTask.id));

  try {
    const v = await asWorker.getVerdict(sdkTask.id);
    record(v.threshold > 0 && v.score >= v.threshold, "SDK getVerdict", `score=${v.score} threshold=${v.threshold} nonce=${v.nonce}`);
  } catch (e) {
    record(false, "SDK getVerdict", String(e).slice(0, 240));
  }
  try {
    const t = await asWorker.getTask(sdkTask.id);
    record(t.status === "Completed", "SDK getTask status", `status=${t.status} enum=${asWorker.taskStatusOf(t)}`);
  } catch (e) {
    record(false, "SDK getTask status", String(e).slice(0, 240));
  }
  try {
    record((await asWorker.verificationThreshold()) > 0, "SDK verificationThreshold", String(await asWorker.verificationThreshold()));
  } catch (e) {
    record(false, "SDK verificationThreshold", String(e).slice(0, 240));
  }
  try {
    record(true, "SDK reputationOf", String(await asWorker.reputationOf(worker.address)));
  } catch (e) {
    record(false, "SDK reputationOf", String(e).slice(0, 240));
  }

  const refundTask2 = await newTask({ from: client, to: worker });
  await advance(8000);
  await sdkTx("SDK refundExpiredTask", asClient.refundExpiredTask(refundTask2.id));

  await sdkTx("SDK increaseStake", asWorker.increaseStake(10n ** 15n));
  await sdkTx("SDK withdrawStake", asWorker.withdrawStake(10n ** 15n));
  await sdkTx("SDK updateMetadata", asWorker.updateMetadata(ethers.id("tools-live-meta")));

  // grantCapability refuses an agent that is not registered: the target must be active.
  await register(owner);
  const blockTs = Number((await provider.getBlock("latest")).timestamp);
  const capHash = ethers.id("tools-live-cap");
  if (await sdkTx("SDK grantCapability", asOwner.grantCapability(owner.address, capHash, blockTs + 604800, 1000n))) {
    try {
      const cap = await asOwner.getCapability(owner.address, capHash);
      record(cap.revoked === false, "SDK getCapability", `revoked=${cap.revoked} expiry=${cap.expiry}`);
    } catch (e) {
      record(false, "SDK getCapability", String(e).slice(0, 240));
    }
    if (await sdkTx("SDK revokeCapability", asOwner.revokeCapability(owner.address, capHash))) {
      const cap = await asOwner.getCapability(owner.address, capHash);
      record(cap.revoked === true, "SDK capability revoked", `revoked=${cap.revoked}`);
    }
  }

  // arbitration through the V5 class
  const v5Task = await newTask({ from: client, to: worker });
  await submit(worker, v5Task.id);
  await sdkTx("SDKv5 createDispute", v5AsClient.createDispute(v5Task.id, ethers.id("tools-live-v5")));
  const v5Dispute = await arbitration.disputeCount();
  await sdkTx("SDKv5 stakeForDispute", v5AsClient.stakeForDispute(v5Dispute, ethers.parseEther("0.002")));
  try {
    record((await v5AsOwner.disputeVoidWindow()) > 0, "SDKv5 disputeVoidWindow", String(await v5AsOwner.disputeVoidWindow()));
  } catch (e) {
    record(false, "SDKv5 disputeVoidWindow", String(e).slice(0, 240));
  }
  const packed = ethers.solidityPackedKeccak256(
    ["uint256", "uint8", "uint16", "uint256", "address"],
    [v5Dispute, 2, 0, 31337, ARB]
  );
  const rulingSig = await owner.signMessage(ethers.getBytes(packed));
  await sdkTx("SDKv5 submitRuling", v5AsOwner.submitRuling(v5Dispute, 2, 0, rulingSig));
  try {
    record((await v5AsOwner.splitBpsOf(v5Dispute)) === 0, "SDKv5 splitBpsOf", String(await v5AsOwner.splitBpsOf(v5Dispute)));
  } catch (e) {
    record(false, "SDKv5 splitBpsOf", String(e).slice(0, 240));
  }
  try {
    const d = await v5AsOwner.disputeRecord(v5Dispute);
    record(d.workerSplitBps === 0, "SDKv5 disputeRecord", `ruling=${d.ruling} workerSplitBps=${d.workerSplitBps} settled=${d.settled}`);
  } catch (e) {
    record(false, "SDKv5 disputeRecord", String(e).slice(0, 240));
  }
  await sdkTx("SDKv5 settleDispute", v5AsOwner.settleDispute(v5Dispute));

  const voidTask2 = await newTask({ from: client, to: worker });
  await submit(worker, voidTask2.id);
  await (await arbitration.connect(client).createDispute(voidTask2.id, ethers.id("tools-live-void"))).wait();
  const voidDispute2 = await arbitration.disputeCount();
  await (await escrow.connect(owner).settleDisputedTask(voidTask2.id, 5000)).wait();
  await sdkTx("SDKv5 voidDispute", v5AsOwner.voidDispute(voidDispute2));

  const failed = results.filter((r) => !r.ok);
  console.log(`\nSUMMARY ${results.length - failed.length}/${results.length} live checks passed`);
  for (const f of failed) console.log(`  FAILED: ${f.name}: ${f.detail}`);
  return failed.length === 0 ? 0 : 1;
}

process.exit(await main());
