const { expect } = require("chai");
const { ethers, upgrades } = require("hardhat");
const {
  SUBMISSION_TYPES,
  attestationArgs,
  domainFor,
  fakeGitIds,
  hashStruct,
  sha256Hex,
  submitAttested,
} = require("./helpers/attestation.cjs");

/**
 * Authorship, on chain.
 *
 * A submission used to be one bytes32: the hash of a string naming a repository.
 * Any registered worker could name a public repository at a real commit and be
 * paid for it, because nothing tied the work to the person submitting it and the
 * hash proved nothing a reader could not recompute from the public URL.
 *
 * Now the worker signs a struct that names the commit, the repository and the tree
 * that will be scored, and the strings needed to check it travel beside it in the
 * event. These tests are the contract's half of that: what it accepts, what it
 * refuses, and what a stranger can recompute from the log alone.
 */
describe("Submission attestation — authorship the chain can check", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("0.5");

  let identity, escrow;
  let owner, client, worker, stranger;

  beforeEach(async function () {
    [owner, client, worker, stranger] = await ethers.getSigners();

    const Identity = await ethers.getContractFactory("CovenantIdentity");
    identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });
  });

  async function fundedTask(workerSigner = worker) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(workerSigner.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    return 1n;
  }

  describe("what it accepts", function () {
    it("stores the attestation hash as the deliverable and emits the evidence", async function () {
      const taskId = await fundedTask();
      const args = await attestationArgs(escrow, worker, taskId);
      const tx = await escrow.connect(worker).submitWork(taskId, ...args);
      const receipt = await tx.wait();

      const expectedHash = hashStruct(args[0]);
      const task = await escrow.getTask(taskId);
      expect(task.metaHash).to.equal(expectedHash);
      expect(task.status).to.equal(3n); // Submitted

      const event = receipt.logs
        .map((log) => {
          try {
            return escrow.interface.parseLog(log);
          } catch {
            return null;
          }
        })
        .find((parsed) => parsed && parsed.name === "SubmissionAttested");

      expect(event, "SubmissionAttested was not emitted").to.not.equal(undefined);
      expect(event.args.taskId).to.equal(taskId);
      expect(event.args.worker).to.equal(worker.address);
      expect(event.args.attestationHash).to.equal(expectedHash);
      expect(event.args.repoUrl).to.equal(args[1]);
      expect(event.args.path).to.equal(args[2]);
      expect(event.args.keyMaterial).to.equal(ethers.hexlify(args[3]));
      expect(event.args.workerSignature).to.equal(args[4]);
    });

    it("accepts a subpath, so a monorepo submission names the tree that was scored", async function () {
      const taskId = await fundedTask();
      const { struct } = await submitAttested(escrow, worker, taskId, { path: "packages/api" });
      expect(struct.pathHash).to.equal(ethers.keccak256(ethers.toUtf8Bytes("packages/api")));
    });

    it("is checkable by someone who only reads the log", async function () {
      // This is the portability requirement as a test: a verifier that was never
      // part of this submission, and holds nothing but the transaction's logs,
      // must be able to recompute every claim the attestation makes.
      const taskId = await fundedTask();
      const args = await attestationArgs(escrow, worker, taskId);
      const tx = await escrow.connect(worker).submitWork(taskId, ...args);
      const receipt = await tx.wait();

      const parsed = receipt.logs
        .map((log) => {
          try {
            return escrow.interface.parseLog(log);
          } catch {
            return null;
          }
        })
        .find((entry) => entry && entry.name === "SubmissionAttested");

      const decoded = ethers.AbiCoder.defaultAbiCoder().decode(
        [
          "uint8",
          "uint256",
          "uint256",
          "address",
          "address",
          "bytes20",
          "bytes32",
          "bytes32",
          "bytes32",
          "bytes32",
          "uint8",
          "uint64",
        ],
        parsed.args.attestation
      );

      // 1. The bytes hash to the value the escrow stored and the verdict binds.
      const recomputed = hashStruct({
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
      });
      expect(recomputed).to.equal(parsed.args.attestationHash);
      expect((await escrow.getTask(taskId)).metaHash).to.equal(recomputed);

      // 2. Every string the event carries hashes to the field that commits to it.
      expect(ethers.keccak256(ethers.toUtf8Bytes(parsed.args.repoUrl))).to.equal(decoded[6]);
      expect(ethers.keccak256(ethers.toUtf8Bytes(parsed.args.path))).to.equal(decoded[7]);
      expect(sha256Hex(parsed.args.keyMaterial)).to.equal(decoded[9]);

      // 3. The worker signed this exact struct, so the record is attributable
      //    without trusting whoever sent the transaction.
      const recovered = ethers.verifyTypedData(
        await domainFor(escrow),
        SUBMISSION_TYPES,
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
        parsed.args.workerSignature
      );
      expect(recovered).to.equal(worker.address);

      // 4. The commit and the tree are the ones the verifier will check out.
      expect("0x" + decoded[5].slice(2)).to.equal("0x" + fakeGitIds(String(taskId)).commit);
      expect(decoded[8]).to.equal(
        ethers.keccak256(ethers.toUtf8Bytes(fakeGitIds(String(taskId)).tree))
      );
    });

    it("replaces the create-time metaHash, so a task's deliverable is the attested one", async function () {
      const now = (await ethers.provider.getBlock("latest")).timestamp;
      const placeholder = ethers.keccak256(ethers.toUtf8Bytes("created with this"));
      await escrow
        .connect(client)
        .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, placeholder, { value: AMOUNT });

      const { attestationHash } = await submitAttested(escrow, worker, 1n);
      const task = await escrow.getTask(1n);
      expect(task.metaHash).to.equal(attestationHash);
      expect(task.metaHash).to.not.equal(placeholder);
    });
  });

  describe("what it refuses", function () {
    it("refuses the pre-attestation submission path", async function () {
      const taskId = await fundedTask();
      await expect(
        escrow.connect(worker)["submitWork(uint256,bytes32)"](taskId, ethers.keccak256(ethers.toUtf8Bytes("x")))
      ).to.be.revertedWithCustomError(escrow, "AttestationRequired");
    });

    it("refuses a commit swapped after the worker signed", async function () {
      // The negative test the reviewer asked for: take a valid attestation, change
      // the commit it names, keep the signature.
      const taskId = await fundedTask();
      const args = await attestationArgs(escrow, worker, taskId);
      const tampered = { ...args[0], commit: "0x" + fakeGitIds("someone-elses-work").commit };
      await expect(escrow.connect(worker).submitWork(taskId, tampered, ...args.slice(1)))
        .to.be.revertedWithCustomError(escrow, "InvalidAttestationSignature");
    });

    it("refuses a repository swapped after the worker signed", async function () {
      const taskId = await fundedTask();
      const args = await attestationArgs(escrow, worker, taskId);
      // Same struct, different URL in the evidence: the hash no longer matches.
      await expect(
        escrow.connect(worker).submitWork(taskId, args[0], "https://github.com/google/go-cmp", args[2], args[3], args[4])
      ).to.be.revertedWithCustomError(escrow, "InvalidAttestation");
    });

    it("refuses an attestation re-signed by a key that is not the worker", async function () {
      // The second negative test: everything is internally consistent, but the
      // signer is not the address the task pays.
      const taskId = await fundedTask();
      const args = await attestationArgs(escrow, worker, taskId);
      const stolen = await attestationArgs(escrow, stranger, taskId);
      // stranger signs a struct that claims to be from the worker
      const forged = await attestationArgs(escrow, stranger, taskId, { worker: worker.address });
      await expect(escrow.connect(worker).submitWork(taskId, forged[0], forged[1], forged[2], forged[3], forged[4]))
        .to.be.revertedWithCustomError(escrow, "InvalidAttestationSignature");
      expect(stolen[0].worker).to.equal(stranger.address);
      expect(args[0].worker).to.equal(worker.address);
    });

    it("refuses an attestation for a commit that was never named, when the field is zero", async function () {
      // A missing commit is the shape of "I delivered nothing in particular".
      const taskId = await fundedTask();
      const args = await attestationArgs(escrow, worker, taskId, { commit: "0x" + "00".repeat(20) });
      await expect(escrow.connect(worker).submitWork(taskId, ...args)).to.be.revertedWithCustomError(
        escrow,
        "InvalidAttestation"
      );
    });

    it("refuses a key that does not match the fingerprint the attestation carries", async function () {
      const taskId = await fundedTask();
      const args = await attestationArgs(escrow, worker, taskId);
      const otherKey = ethers.toUtf8Bytes("ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOTHERKEY another");
      await expect(escrow.connect(worker).submitWork(taskId, args[0], args[1], args[2], otherKey, args[4]))
        .to.be.revertedWithCustomError(escrow, "InvalidAttestation");
    });

    it("refuses an attestation that names another task, chain, escrow or worker", async function () {
      const taskId = await fundedTask();

      const wrongTask = await attestationArgs(escrow, worker, taskId, { taskId: taskId + 1n });
      await expect(escrow.connect(worker).submitWork(taskId, ...wrongTask)).to.be.revertedWithCustomError(
        escrow,
        "InvalidAttestation"
      );

      const wrongChain = await attestationArgs(escrow, worker, taskId, { chainId: 1 });
      await expect(escrow.connect(worker).submitWork(taskId, ...wrongChain)).to.be.revertedWithCustomError(
        escrow,
        "InvalidAttestation"
      );

      const wrongEscrow = await attestationArgs(escrow, worker, taskId, { escrow: stranger.address });
      await expect(escrow.connect(worker).submitWork(taskId, ...wrongEscrow)).to.be.revertedWithCustomError(
        escrow,
        "InvalidAttestation"
      );

      const wrongWorker = await attestationArgs(escrow, worker, taskId, { worker: stranger.address });
      await expect(escrow.connect(worker).submitWork(taskId, ...wrongWorker)).to.be.revertedWithCustomError(
        escrow,
        "InvalidAttestation"
      );
    });

    it("refuses a stale or future-dated attestation", async function () {
      const taskId = await fundedTask();
      const now = (await ethers.provider.getBlock("latest")).timestamp;

      const stale = await attestationArgs(escrow, worker, taskId, { issuedAt: now - 24 * HOUR - 60 });
      await expect(escrow.connect(worker).submitWork(taskId, ...stale)).to.be.revertedWithCustomError(
        escrow,
        "AttestationNotFresh"
      );

      const future = await attestationArgs(escrow, worker, taskId, { issuedAt: now + 10 * 60 });
      await expect(escrow.connect(worker).submitWork(taskId, ...future)).to.be.revertedWithCustomError(
        escrow,
        "AttestationNotFresh"
      );
    });

    it("refuses a second submission, so a paid-for deliverable cannot be swapped", async function () {
      const taskId = await fundedTask();
      await submitAttested(escrow, worker, taskId);
      await expect(escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId))))
        .to.be.revertedWithCustomError(escrow, "NotFunded");
    });

    it("refuses a submission from anyone but the worker", async function () {
      const taskId = await fundedTask();
      await expect(escrow.connect(client).submitWork(taskId, ...(await attestationArgs(escrow, client, taskId))))
        .to.be.revertedWithCustomError(escrow, "NotWorker");
    });

    it("refuses a submission after the deadline", async function () {
      const now = (await ethers.provider.getBlock("latest")).timestamp;
      const deadline = now + 2 * HOUR + 120;
      await escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.ZeroHash, { value: AMOUNT });
      await ethers.provider.send("evm_setNextBlockTimestamp", [deadline + 1]);

      const args = await attestationArgs(escrow, worker, 1n, { issuedAt: deadline + 1 });
      await expect(escrow.connect(worker).submitWork(1n, ...args)).to.be.revertedWithCustomError(
        escrow,
        "DeadlineExceeded"
      );
    });
  });
});
