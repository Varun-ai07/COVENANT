/**
 * The live end-to-end on Base Sepolia: authorship, portability, verdict, release.
 *
 * This is the only run that counts. A local hardhat chain proves the code
 * agrees with itself; it cannot prove that a stranger can check an attestation,
 * because the stranger is simulated. Here the attestation is written to a real
 * public chain by a real worker key, read back out of the event log by the
 * verifier's own process, and the money moves because of it.
 *
 * It refuses to run against an escrow that does not have the attestation
 * surface: the first thing it does is ask the escrow for submissionDigest().
 * Against the old escrow every submission would revert AttestationRequired and
 * a failed attempt would prove nothing about anything.
 *
 * Environment:
 *   CLIENT_PRIVATE_KEY     funded key that creates and funds the task, then releases it
 *   WORKER_PRIVATE_KEY     the worker agent key (registered here if it is not)
 *   VERIFIER_PRIVATE_KEY   the escrow's verifier key, the one that signs verdicts
 *   GITHUB_TOKEN           token that can push to LIVE_REPO
 *   LIVE_REPO              owner/name of a public repository (default Varun-ai07/COVENANT)
 *   LIVE_ESCROW            escrow address (default the December deployment)
 *
 * What it prints for each step: the transaction, its gas, and the value read back.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ethers } from "ethers";
import { verifyCommitSignature } from "../../mcp/dist/lib/commit-signature.js";
import { commitSignatureScheme } from "../../proof/lib/attestation.mjs";
import {
  SUBMISSION_TYPES,
  artifactHashOf,
  encodeAttestation,
  hashStruct,
  structOf,
  submissionDomain,
} from "../../mcp/dist/lib/deliverable.js";

const RPC = process.env.LIVE_RPC ?? "https://sepolia.base.org";
const ESCROW = process.env.LIVE_ESCROW ?? "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
const IDENTITY = process.env.LIVE_IDENTITY ?? "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf";
const LIVE_REPO = process.env.LIVE_REPO ?? "Varun-ai07/COVENANT";
const MIN_AMOUNT = 1n; // the escrow refuses amount == 0 and nothing else

const abi = (path) => JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8"));
const escrowAbi = abi("../../mcp/src/abis/CovenantEscrow.json").abi ?? abi("../../mcp/src/abis/CovenantEscrow.json");
const identityAbi = abi("../../mcp/src/abis/CovenantIdentity.json").abi ?? abi("../../mcp/src/abis/CovenantIdentity.json");

// cacheTimeout 0: the refusals below are real transactions that revert on chain
// and still consume a nonce. With a cached nonce the next send reuses one and
// the node answers NONCE_EXPIRED, which reads like a broken flow and is not.
const provider = new ethers.JsonRpcProvider(RPC, undefined, { batchMaxCount: 1, cacheTimeout: 0 });
const key = (name) => {
  const v = (process.env[name] ?? "").trim();
  if (!v) throw new Error(`${name} is not set`);
  return v.startsWith("0x") ? v : `0x${v}`;
};
const client = new ethers.Wallet(key("CLIENT_PRIVATE_KEY"), provider);
const worker = new ethers.Wallet(key("WORKER_PRIVATE_KEY"), provider);
const verifierKey = key("VERIFIER_PRIVATE_KEY");

const escrow = new ethers.Contract(ESCROW, escrowAbi, provider);
const identity = new ethers.Contract(IDENTITY, identityAbi, provider);

const results = [];
const step = (title) => console.log(`\n=== ${title}`);
const note = (text) => console.log(`    ${text}`);
function record(what, detail) {
  results.push({ what, detail });
  console.log(`  ✓ ${what}: ${detail}`);
}

async function send(label, promise) {
  const tx = await promise;
  const rc = await tx.wait();
  const gas = rc.gasUsed * (rc.gasPrice ?? 0n);
  record(label, `tx ${rc.hash}, block ${rc.blockNumber}, gas ${rc.gasUsed} (${ethers.formatEther(gas)} ETH)`);
  return rc;
}

async function expectRevert(label, expectName, fn) {
  try {
    const tx = await fn();
    if (tx?.wait) await tx.wait();
    throw new Error(`${label} was ACCEPTED; it must be refused`);
  } catch (e) {
    // Decode the revert against the escrow's own ABI, so the refusal is reported
    // by the name the contract uses rather than "unknown custom error".
    const data = e?.data ?? e?.info?.error?.data ?? e?.revert?.data ?? e?.error?.data;
    let name = null;
    if (typeof data === "string" && data.startsWith("0x") && data.length >= 10) {
      try {
        name = escrow.interface.parseError(data)?.name ?? null;
      } catch {
        name = null;
      }
    }
    if (!name) name = e?.revert?.name || e?.errorName || e?.shortMessage || e?.message || String(e);
    if (String(name).includes("was ACCEPTED")) throw e;
    const ok = String(name).includes(expectName);
    console.log(`  ${ok ? "✓" : "✗"} ${label}: refused with ${name}`);
    if (!ok) throw new Error(`${label} reverted with ${name}, expected ${expectName}`);
    results.push({ what: label, detail: `refused with ${name}` });
  }
}

async function main() {
  const net = await provider.getNetwork();
  const chainId = Number(net.chainId);
  console.log(`Base Sepolia (chain ${chainId}), escrow ${ESCROW}`);
  console.log(`client ${client.address} · worker ${worker.address}`);

  step("0. preflight: the escrow has the attestation surface");
  let attestationVersion;
  try {
    attestationVersion = await escrow.ATTESTATION_VERSION();
  } catch (e) {
    throw new Error(
      `the escrow at ${ESCROW} has no ATTESTATION_VERSION(): it is not upgraded yet, and a submission would revert AttestationRequired. Nothing was sent. (${e.shortMessage || e.message})`
    );
  }
  record("escrow carries the attestation surface", `ATTESTATION_VERSION ${attestationVersion}`);
  const configuredVerifier = await escrow.verifier();
  if (configuredVerifier.toLowerCase() !== ethers.computeAddress(verifierKey).toLowerCase()) {
    throw new Error(`the escrow's verifier is ${configuredVerifier}, not the VERIFIER_PRIVATE_KEY given`);
  }
  record("escrow verifier matches the key that will sign", configuredVerifier);

  const balances = async () => ({
    client: await provider.getBalance(client.address),
    worker: await provider.getBalance(worker.address),
    verifier: await provider.getBalance(ethers.computeAddress(verifierKey)),
    escrow: await provider.getBalance(ESCROW),
  });
  const before = await balances();
  for (const [who, v] of Object.entries(before)) note(`${who}: ${ethers.formatEther(v)} ETH`);

  step("1. a real public commit, signed with a real key");
  // A rehearsal against a local chain cannot push, and must not pretend to: with
  // LIVE_REPO_DIR set the commit is built in a local repository and the repoUrl
  // is that path, so every contract call and the verifier's clone are exercised
  // without a public repository. The live run is the one without this variable.
  const localDir = process.env.LIVE_REPO_DIR;
  const repoUrl = localDir ? `file://${localDir}` : `https://github.com/${LIVE_REPO}`;
  const dir = localDir ?? mkdtempSync(join(tmpdir(), "covenant-live-"));
  // The commit is signed with an OpenPGP key by default: that is what a worker
  // actually produces when they sign on GitHub with an uploaded GPG key, and it
  // is the scheme the verifier must be given. LIVE_COMMIT_KEY=<ssh key path>
  // switches to the ssh variant.
  const sshKeyPath = process.env.LIVE_COMMIT_KEY;
  const gpgHome = mkdtempSync(join(tmpdir(), "covenant-gnupg-"));
  const gpg = (args, input) =>
    execFileSync("gpg", ["--homedir", gpgHome, "--batch", "--yes", ...args], { stdio: "pipe", input, timeout: 60000 });
  let signingKeyFingerprint = null;
  if (!sshKeyPath) {
    gpg(["--pinentry-mode", "loopback", "--passphrase", "", "--quick-generate-key", "covenant live <live@corvenlabs.org>", "ed25519", "sign", "1y"]);
    const cols = gpg(["--with-colons", "--list-keys"]).toString();
    const line = cols.split("\n").find((l) => l.startsWith("fpr:"));
    if (!line) throw new Error("gpg did not report a fingerprint for the key it just made");
    signingKeyFingerprint = line.split(":")[9];
  }
  if (!localDir) {
    const token = process.env.GITHUB_TOKEN ?? "";
    const cloneUrl = token ? `https://x-access-token:${token}@github.com/${LIVE_REPO}.git` : repoUrl;
    execFileSync("git", ["clone", "--quiet", "--depth", "1", cloneUrl, dir], { stdio: "pipe", timeout: 120000 });
  }
  const branch = `live-e2e/${Date.now()}`;
  execFileSync("git", ["-C", dir, "checkout", "--quiet", "-b", branch], { stdio: "pipe" });
  execFileSync("mkdir", ["-p", join(dir, "live-e2e")]);
  // Unique per run: a second rehearsal in the same repository has to produce a
  // commit, not "nothing to commit".
  writeFileSync(
    join(dir, "live-e2e", "README.md"),
    `# live end-to-end\n\nA signed commit exists so a stranger can clone it and check the attestation.\n\nrun ${new Date().toISOString()} ${Math.random().toString(36).slice(2)}\n`
  );
  execFileSync("git", ["-C", dir, "add", "live-e2e/README.md"], { stdio: "pipe" });
  const signArgs = sshKeyPath
    ? ["-c", "gpg.format=ssh", "-c", `user.signingkey=${sshKeyPath}`]
    : ["-c", "gpg.program=gpg", "-c", `user.signingkey=${signingKeyFingerprint}`, "-c", "commit.gpgsign=true"];
  execFileSync(
    "git",
    ["-C", dir, "-c", "user.name=covenant-live", "-c", "user.email=live@corvenlabs.org", ...signArgs, "commit", "-S", "-m", "live end-to-end: a signed commit to attest"],
    { stdio: "pipe", env: { ...process.env, GNUPGHOME: gpgHome }, timeout: 60000 }
  );
  if (!localDir) execFileSync("git", ["-C", dir, "push", "--quiet", "origin", branch], { stdio: "pipe", timeout: 120000 });
  const commit = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();

  // The scheme comes out of the commit, never out of this script: the verifier
  // reads the same bytes and refuses an attestation whose scheme disagrees.
  const { scheme, armor } = commitSignatureScheme(dir, commit);
  if (!armor) throw new Error("the commit came out unsigned, so no attestation can bind its author");
  const keyMaterial = sshKeyPath
    ? `0x${Buffer.from(readFileSync(sshKeyPath, "utf8").trim(), "utf8").toString("hex")}`
    : `0x${Buffer.from(gpg(["--armor", "--export", signingKeyFingerprint]).toString().trim(), "utf8").toString("hex")}`;

  // Check it here, with the verifier's own code, before any gas is spent: the
  // key in the attestation must verify this commit under this scheme.
  verifyCommitSignature({ repoDir: dir, commit, keyMaterial, keyScheme: scheme });
  record("commit signature verified locally", `scheme ${scheme} (${scheme === 1 ? "openpgp" : "ssh"}), key ${keyMaterial.slice(0, 26)}...`);
  const path = "live-e2e";
  const treeId = execFileSync("git", ["-C", dir, "rev-parse", `${commit}:${path}`], { encoding: "utf8" }).trim();
record("signed commit pushed", `${repoUrl} branch ${branch} commit ${commit}`);
  record("tree at the attested path", `${path} -> ${treeId}`);

  step("2. a registered worker, and a task funded with the contract's minimum");
  const agent = await identity.getAgent(worker.address);
  if (!agent.active) {
    const minimum = await identity.minimumStake();
    await send("identity.register(worker)", identity.connect(worker).register(minimum, ethers.id("live-e2e-worker"), { value: minimum }));
    record("worker registered with the minimum stake", `${ethers.formatEther(minimum)} ETH`);
  } else {
    record("worker is already a registered agent", `stake ${ethers.formatEther(agent.stake)} ETH`);
  }
  const deadline = Number((await provider.getBlock("latest")).timestamp) + 7200;
  await send(
    "escrow.createTask",
    escrow.connect(client).createTask(worker.address, MIN_AMOUNT, deadline, ethers.id("live-e2e"), { value: MIN_AMOUNT })
  );
  const taskId = await escrow.taskCount();
  record("task funded with the minimum the contract accepts", `taskId ${taskId}, ${MIN_AMOUNT} wei`);

  // One attestation, built honestly, then used to prove what the escrow refuses.
  const build = async ({ signerKey = worker, issuedAt, workerField = worker.address } = {}) => {
    const struct = structOf({
      taskId,
      chainId,
      escrow: ESCROW,
      worker: workerField,
      repoUrl,
      commit,
      path,
      artifactHash: artifactHashOf(treeId),
      keyMaterial,
      keyScheme: scheme,
      issuedAt: issuedAt ?? Math.floor(Date.now() / 1000),
    });
    const signer = signerKey === worker ? worker : new ethers.Wallet(signerKey, provider);
    const workerSignature = await signer.signTypedData(
      submissionDomain(chainId, ESCROW),
      SUBMISSION_TYPES,
      { ...struct, chainId: BigInt(struct.chainId) }
    );
    return { struct, workerSignature, attestation: encodeAttestation({ struct, repoUrl, path, keyMaterial, workerSignature }) };
  };

  step("3. what the escrow must refuse");
  const honest = await build();
  await expectRevert("a submission naming a repository the attestation does not cover", "InvalidAttestation", () =>
    escrow
      .connect(worker)
      .submitWork(taskId, honest.struct, "https://github.com/pallets/itsdangerous", path, keyMaterial, honest.workerSignature)
  );
  const stranger = ethers.Wallet.createRandom();
  const strangerSigned = await build({ signerKey: stranger.privateKey });
  await expectRevert("an attestation signed by a key that is not the worker", "InvalidAttestationSignature", () =>
    escrow.connect(worker).submitWork(taskId, strangerSigned.struct, repoUrl, path, keyMaterial, strangerSigned.workerSignature)
  );
  const stale = await build({ issuedAt: Math.floor(Date.now() / 1000) - 3 * 24 * 3600 });
  await expectRevert("an attestation older than the freshness window", "AttestationNotFresh", () =>
    escrow.connect(worker).submitWork(taskId, stale.struct, repoUrl, path, keyMaterial, stale.workerSignature)
  );

  step("4. the real submission");
  const rc = await send(
    "escrow.submitWork(attestation)",
    escrow.connect(worker).submitWork(taskId, honest.struct, repoUrl, path, keyMaterial, honest.workerSignature)
  );
  const attested = rc.logs
    .map((l) => {
      try {
        return escrow.interface.parseLog(l);
      } catch {
        return null;
      }
    })
    .find((l) => l && l.name === "SubmissionAttested");
  if (!attested) throw new Error("no SubmissionAttested log in the submission receipt");
  record("SubmissionAttested emitted", `attestationHash ${attested.args.attestationHash ?? attested.args[1]}`);
  const task = await escrow.getTask(taskId);
  record("task is Submitted with the attestation hash as metaHash", `status ${task.status}, metaHash ${task.metaHash}`);

  step("5. the verifier's own process picks it up");
  process.env.COVENANT_ESCROW_ADDRESS = ESCROW;
  const { AutoVerifier } = await import("../../mcp/dist/auto-verifier.js");
  const loop = new AutoVerifier({ privateKey: verifierKey, rpcUrl: RPC, pollIntervalMs: 3000 });
  await loop.start(3000);
  note("auto-verifier polling; it reads the log, verifies the attestation, checks out the tree, scores and signs");
  const verdict = await waitForVerdict(taskId, rc.blockNumber);
  loop.stop?.();
  record(
    "verdict signed by the verifier",
    `score ${verdict.score}, passed ${verdict.passed}, tx ${verdict.hash}`
  );

  step("6. the release");
  const message = ethers.solidityPackedKeccak256(["uint256", "uint256", "address"], [taskId, chainId, ESCROW]);
  const signature = await client.signMessage(ethers.getBytes(message));
  await send("escrow.completeTask", escrow.connect(client).completeTask(taskId, signature));
  const after = await balances();
  const delta = (who) => ethers.formatEther(after[who] - before[who]);
  record("balances moved", `client ${delta("client")} ETH, worker ${delta("worker")} ETH, escrow ${delta("escrow")} ETH`);
  const done = await escrow.getTask(taskId);
  record("task completed", `status ${done.status}`);

  step("summary");
  for (const r of results) console.log(`  - ${r.what}: ${r.detail}`);
  rmSync(dir, { recursive: true, force: true });
}

async function waitForVerdict(taskId, fromBlock, timeoutMs = 10 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const events = await escrow.queryFilter(escrow.filters.VerdictSubmitted(taskId), fromBlock);
    if (events.length > 0) {
      const e = events[events.length - 1];
      return { score: e.args.score ?? e.args[1], passed: e.args.passed ?? e.args[3], hash: e.transactionHash };
    }
    await new Promise((r) => setTimeout(r, 5000));
  }
  throw new Error(`no verdict for task ${taskId} within ten minutes`);
}

main().catch((e) => {
  console.error(`\nlive end-to-end failed: ${e?.message ?? e}`);
  process.exitCode = 1;
});
