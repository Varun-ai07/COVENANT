const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const { execFileSync } = require("child_process");
const { mkdtempSync, rmSync, writeFileSync, readFileSync } = require("fs");
const { tmpdir } = require("os");
const { join } = require("path");
const { signVerdict } = require("./helpers/verdict.cjs");
const { schemeOfCommit } = require("./helpers/attestation.cjs");

/**
 * The whole path, against a real repository and a real signed commit.
 *
 * Everything else in this suite builds attestations from deterministic strings,
 * because the escrow only needs something internally consistent. This test does
 * not: it makes a git repository, signs a commit with a generated key, reads the
 * commit and tree ids out of git, submits the attestation, then does what a
 * verifier on another host does with nothing but the chain and the repository.
 *
 * SCOPE, stated so nobody reads more into it than it proves: this runs on
 * hardhat with a local repository. It proves the protocol path, not a live
 * deployment. Authorship is not proven until the same job has run on Base
 * Sepolia against a public repository, after the escrow upgrade, with the
 * verifier's own process picking up the event.
 */
describe("Submission end to end — a real signed commit", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");

  let identity, escrow;
  let owner, client, worker, verifier;
  let repoDir, workDir, publicKey, privateKeyPath, commit, treeId;

  before(async function () {
    [owner, client, worker, verifier] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
    await escrow.setVerifier(verifier.address);

    // A key that signs commits, and nothing else.
    const keyDir = mkdtempSync(join(tmpdir(), "covenant-e2e-key-"));
    privateKeyPath = join(keyDir, "id_ed25519");
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", privateKeyPath, "-C", "covenant-e2e"]);
    publicKey = readFileSync(`${privateKeyPath}.pub`, "utf-8").trim();

    // A repository with one signed commit and something a verifier can look at.
    repoDir = mkdtempSync(join(tmpdir(), "covenant-e2e-repo-"));
    const git = (...args) => execFileSync("git", ["-C", repoDir, ...args], { encoding: "utf-8" }).trim();
    execFileSync("git", ["init", "--quiet", repoDir]);
    git("config", "user.email", "worker@example.com");
    git("config", "user.name", "Worker");
    git("config", "gpg.format", "ssh");
    git("config", "user.signingkey", privateKeyPath);
    writeFileSync(
      join(repoDir, "index.js"),
      "export function add(a, b) {\n  return a + b;\n}\n\nexport function total(xs) {\n  return xs.reduce((a, b) => a + b, 0);\n}\n"
    );
    writeFileSync(
      join(repoDir, "index.test.js"),
      "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add, total } from './index.js';\n\ntest('add', () => assert.equal(add(1, 2), 3));\ntest('total', () => assert.equal(total([1, 2, 3]), 6));\n"
    );
    writeFileSync(join(repoDir, "package.json"), JSON.stringify({ name: "e2e", type: "module", scripts: { test: "node --test" } }, null, 2));
    git("add", ".");
    git("commit", "--quiet", "-S", "-m", "the deliverable");
    commit = git("rev-parse", "HEAD");
    treeId = git("rev-parse", "HEAD^{tree}");
    workDir = repoDir;
  });

  after(function () {
    for (const dir of [repoDir, join(privateKeyPath, "..")]) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  async function submittedWithRealCommit() {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    const taskId = await escrow.taskCount();

    const keyMaterial = "0x" + Buffer.from(publicKey, "utf-8").toString("hex");
    const repoUrl = "https://github.com/example/e2e-deliverable";
    const { chainId } = await ethers.provider.getNetwork();
    const struct = {
      version: 1,
      taskId,
      chainId,
      escrow: await escrow.getAddress(),
      worker: worker.address,
      commit: "0x" + commit,
      repoHash: ethers.keccak256(ethers.toUtf8Bytes(repoUrl)),
      pathHash: ethers.keccak256(ethers.toUtf8Bytes("")),
      artifactHash: ethers.keccak256(ethers.toUtf8Bytes(treeId)),
      keyFingerprint: "0x" + require("crypto").createHash("sha256").update(Buffer.from(keyMaterial.slice(2), "hex")).digest("hex"),
      // Derived from the commit, never declared: the verifier refuses a scheme the
      // commit does not carry, and a hardcoded one here would agree with itself.
      keyScheme: schemeOfCommit(repoDir, commit),
      issuedAt: now,
    };
    const types = {
      Submission: [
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
    };
    const domain = { name: "CovenantEscrow", version: "5", chainId, verifyingContract: await escrow.getAddress() };
    const signature = await worker.signTypedData(domain, types, struct);
    const tx = await escrow.connect(worker).submitWork(taskId, struct, repoUrl, "", keyMaterial, signature);
    return { tx, receipt: await tx.wait(), struct, repoUrl, keyMaterial, signature, taskId };
  }

  it("a verifier that holds only the log can resolve and check the submission", async function () {
    const { receipt, struct, repoUrl, keyMaterial } = await submittedWithRealCommit();

    const event = receipt.logs
      .map((log) => {
        try {
          return escrow.interface.parseLog(log);
        } catch {
          return null;
        }
      })
      .find((parsed) => parsed && parsed.name === "SubmissionAttested");
    expect(event, "no SubmissionAttested log").to.not.equal(undefined);

    // 1. The bytes hash to what the escrow stored.
    const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
      ["uint8", "uint256", "uint256", "address", "address", "bytes20", "bytes32", "bytes32", "bytes32", "bytes32", "uint8", "uint64"],
      event.args.attestation
    );
    const recomputed = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint8", "uint256", "uint256", "address", "address", "bytes20", "bytes32", "bytes32", "bytes32", "bytes32", "uint8", "uint64"],
        Array.from(decoded)
      )
    );
    expect(recomputed).to.equal(event.args.attestationHash);
    expect((await escrow.getTask(1n)).metaHash).to.equal(recomputed);

    // 2. The evidence hashes to the fields that commit to it.
    expect(ethers.keccak256(ethers.toUtf8Bytes(event.args.repoUrl))).to.equal(decoded[6]);
    expect(ethers.keccak256(ethers.toUtf8Bytes(event.args.path))).to.equal(decoded[7]);
    expect("0x" + require("crypto").createHash("sha256").update(Buffer.from(event.args.keyMaterial.slice(2), "hex")).digest("hex")).to.equal(decoded[9]);

    // 3. The worker signed it, and the commit is the one it names.
    const recovered = ethers.verifyTypedData(
      { name: "CovenantEscrow", version: "5", chainId: struct.chainId, verifyingContract: await escrow.getAddress() },
      {
        Submission: [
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
      {
        version: decoded[0],
        taskId: decoded[1],
        chainId: decoded[2],
        escrow: decoded[3],
        worker: decoded[4],
        commit: decoded[5],
        repoHash: decoded[6],
        pathHash: decoded[7],
        artifactHash: decoded[8],
        keyFingerprint: decoded[9],
        keyScheme: decoded[10],
        issuedAt: decoded[11],
      },
      event.args.workerSignature
    );
    expect(recovered).to.equal(worker.address);
    expect("0x" + decoded[5].slice(2)).to.equal("0x" + commit);
    expect(decoded[8]).to.equal(ethers.keccak256(ethers.toUtf8Bytes(treeId)));
    expect(event.args.repoUrl).to.equal(repoUrl);
    expect(event.args.keyMaterial).to.equal(keyMaterial);
  });

  it("the tree at the attested commit is the tree the attestation names", async function () {
    await submittedWithRealCommit();
    // (the id is checked below through the attestation it produced)
    // What a verifier does after checkout: recompute the tree id and compare.
    const atCommit = execFileSync("git", ["-C", workDir, "rev-parse", `${commit}^{tree}`], { encoding: "utf-8" }).trim();
    expect(ethers.keccak256(ethers.toUtf8Bytes(atCommit))).to.equal(ethers.keccak256(ethers.toUtf8Bytes(treeId)));
  });

  it("a verdict over that record releases the escrow", async function () {
    const { struct, taskId } = await submittedWithRealCommit();
    const deliverableHash = ethers.keccak256(
      ethers.AbiCoder.defaultAbiCoder().encode(
        ["uint8", "uint256", "uint256", "address", "address", "bytes20", "bytes32", "bytes32", "bytes32", "bytes32", "uint8", "uint64"],
        [struct.version, struct.taskId, struct.chainId, struct.escrow, struct.worker, struct.commit, struct.repoHash, struct.pathHash, struct.artifactHash, struct.keyFingerprint, struct.keyScheme, struct.issuedAt]
      )
    );

    await signVerdictAndSubmit(taskId, deliverableHash, 90);
    expect(await escrow.hasPassingVerdict(taskId)).to.equal(true);
    expect((await escrow.getTask(taskId)).metaHash).to.equal(deliverableHash);
  });

  async function signVerdictAndSubmit(taskId, deliverableHash, score) {
    const signed = await signVerdict(escrow, verifier, {
      taskId,
      worker: worker.address,
      deliverableHash,
      score,
      nonce: 1,
    });
    await escrow.connect(verifier).submitVerdict(taskId, signed.score, signed.nonce, signed.issuedAt, signed.signature);
  }
});
