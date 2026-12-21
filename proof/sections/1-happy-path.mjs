/**
 * Section 1 — the full happy path, proved with balances read back from chain.
 *
 * register (stake) -> createTask (ETH locked) -> submitWork -> real verifier
 * score -> client approval signature -> completeTask -> escrow released.
 */
import { ethers } from "ethers";
import { runSection, check, pass, fail, observe } from "../lib/checks.mjs";
import {
  contracts,
  wallets,
  taskRecord,
  submitVerdict,
  STATUS,
  eth,
  chainId,
  reconnectAfterBlock,
} from "../lib/seed.mjs";
import { ROOT } from "../lib/chain.mjs";
import { artifact } from "../lib/chain.mjs";

const STAKE = ethers.parseEther("0.01");
const AMOUNT = ethers.parseEther("0.5");
const REPO = "https://github.com/Varun-ai07/COVENANT";

await runSection("1. full happy path", async () => {
  let { p, identity, escrow } = contracts();
  let { client, worker } = wallets();
  const escrowAddress = await escrow.getAddress();

  const receipts = [];
  const send = async (label, promise) => {
    const tx = await promise;
    const rc = await tx.wait();
    receipts.push({ label, rc, from: tx.from });
    observe(`${label} tx ${rc.hash}`);
    return rc;
  };
  const gasPaid = async (address) => {
    let total = 0n;
    for (const { rc, from } of receipts) {
      if (from.toLowerCase() !== address.toLowerCase()) continue;
      const tx = await p.getTransaction(rc.hash);
      total += rc.gasUsed * (tx?.gasPrice ?? 0n);
    }
    return total;
  };

  const start = {
    client: await p.getBalance(client.address),
    worker: await p.getBalance(worker.address),
  };

  await send("identity.register(client)", identity.connect(client).register(STAKE, ethers.id("client"), { value: STAKE }));
  await send("identity.register(worker)", identity.connect(worker).register(STAKE, ethers.id("worker"), { value: STAKE }));

  const aClient = await identity.getAgent(client.address);
  const aWorker = await identity.getAgent(worker.address);
  check(
    "both agents registered with stake",
    aClient.active && aWorker.active && aClient.stake === STAKE && aWorker.stake === STAKE,
    "2 active agents, 0.01 ETH each",
    `client active=${aClient.active} stake=${eth(aClient.stake)}, worker active=${aWorker.active} stake=${eth(aWorker.stake)}`
  );
  const repBefore = { client: Number(aClient.reputation), worker: Number(aWorker.reputation) };

  const deadline = Number((await p.getBlock("latest")).timestamp) + 4200;
  await send(
    "escrow.createTask",
    escrow.connect(client).createTask(worker.address, AMOUNT, deadline, ethers.id("deliver"), { value: AMOUNT })
  );
  const taskId = await escrow.taskCount();

  const afterCreate = await taskRecord(taskId);
  check(
    "task is Funded with the ETH in escrow",
    afterCreate.status === 2 &&
      afterCreate.amount === AMOUNT &&
      (await p.getBalance(escrowAddress)) === AMOUNT &&
      (await escrow.totalEscrowed()) === AMOUNT,
    "status 2 Funded, amount 0.5 ETH, escrow balance 0.5, totalEscrowed 0.5",
    `status ${afterCreate.status} ${STATUS[afterCreate.status]}, amount ${eth(afterCreate.amount)}, ` +
      `escrow ${eth(await p.getBalance(escrowAddress))}, totalEscrowed ${eth(await escrow.totalEscrowed())}`
  );

  const { attestationArgs } = await import("../lib/attestation.mjs");
  await send(
    "escrow.submitWork",
    escrow.connect(worker).submitWork(taskId, ...(await attestationArgs(escrow, worker, taskId, { repoUrl: REPO })))
  );
  const afterSubmit = await taskRecord(taskId);
  check(
    "worker submission moves the task to Submitted",
    afterSubmit.status === 3,
    "status 3 Submitted",
    `status ${afterSubmit.status} ${STATUS[afterSubmit.status]}`
  );

  let verification = null;
  try {
    // The verifier engine scores a tree. Section 1 scores this branch itself:
    // the code that is being released is the code under test.
    const { scoreRepository } = await import("../../mcp/dist/lib/verify.js");
    verification = await scoreRepository(ROOT, {
      repoUrl: ROOT,
      requirements: "A working agent-task escrow protocol",
      depth: "standard",
    });
  } catch (e) {
    fail("real verifier scores the deliverable", "a numeric score", `verifier threw: ${e && e.message}`);
  }
  if (verification) {
    check(
      "the verifier passes the tree that is being released",
      Number.isInteger(verification.score) &&
        verification.score >= 70 &&
        verification.verdict === "pass",
      "score at or above the 70 gate, verdict pass, for this branch",
      `score ${verification.score}, verdict "${verification.verdict}", ${verification.gates?.length ?? 0} gates, ` +
        `${verification.signals?.length ?? 0} signals`
    );
    observe(
      `verifier on this tree: score ${verification.score}, verdict ${verification.verdict}, engine ${verification.engineVersion || "?"}` +
        (verification.gates ? `, gates: ${verification.gates.map((g) => `${g.id}=${g.passed ? "pass" : "fail"}`).join(" ")}` : "") +
        // A failed gate that reports only its name is a gate the worker cannot act
        // on: the verifier says the tree leaked something and refuses to say what,
        // so the only move is to guess or to strip files until it goes quiet. The
        // engine already carries the file, the line and the rule for a secret.
        (verification.gates
          ? verification.gates
              .filter((g) => !g.passed && g.detail)
              .map((g) => `\n        ${g.id}: ${g.detail}`)
              .join("")
          : "")
    );
  }

  // The verifier just blocked this process for the length of its sandboxed
  // install and test run (spawnSync), which is long enough for the node to close
  // the idle RPC socket. Every call below would then die with "socket hang up"
  // while the chain is perfectly healthy. Check the chain on a fresh connection
  // and rebind the client handles to it first; if the node really did die, the
  // check fails with its exit status and output instead of a socket error.
  ({ p, identity, escrow, client, worker } = await reconnectAfterBlock("after the verifier"));
  const blockAfterVerifier = await p.getBlockNumber();
  check(
    "the chain is still there after the verifier ran",
    Number.isInteger(blockAfterVerifier),
    "a block number read over a fresh connection",
    `block ${blockAfterVerifier}`
  );

  const message = ethers.solidityPackedKeccak256(
    ["uint256", "uint256", "address"],
    [taskId, await chainId(), escrowAddress]
  );
  const signature = await client.signMessage(ethers.getBytes(message));

  // The client's signature alone must no longer release money: the escrow needs
  // a verifier verdict for the submitted deliverable.
  let bareRelease = { reverted: false };
  try {
    const tx = await escrow.connect(client).completeTask(taskId, signature);
    await tx.wait();
  } catch (e) {
    bareRelease = { reverted: true, error: (e.shortMessage || e.reason || e.message || "").slice(0, 160) };
  }
  check(
    "the escrow refuses to release without a verifier verdict",
    bareRelease.reverted,
    "completeTask reverts on a client signature alone",
    bareRelease.reverted ? bareRelease.error : "released without a verdict"
  );

  // The verifier attests the score the real verifier produced.
  const verdictScore = verification ? verification.score : 85;
  const verdict = await submitVerdict(wallets().deployer, {
    taskId,
    worker: worker.address,
    // The deliverable a verdict must name is what the escrow stored at submission:
    // the attestation's hash, not a hash the proof recomputes from the URL.
    deliverableHash: (await taskRecord(taskId)).metaHash,
    score: verdictScore,
  });
  console.log(`  [tx] escrow.submitVerdict -> ${verdict.hash}`);

  check(
    "the verdict on record clears the threshold",
    await escrow.hasPassingVerdict(taskId),
    "hasPassingVerdict true for a score at or above 70",
    `score ${verdictScore}, hasPassingVerdict ${await escrow.hasPassingVerdict(taskId)}`
  );

  await send("escrow.completeTask", escrow.connect(client).completeTask(taskId, signature));

  const final = await taskRecord(taskId);
  check(
    "task is Completed and escrow accounting released",
    final.status === 5 && (await p.getBalance(escrowAddress)) === 0n && (await escrow.totalEscrowed()) === 0n,
    "status 5 Completed, escrow balance 0, totalEscrowed 0",
    `status ${final.status} ${STATUS[final.status]}, escrow ${eth(await p.getBalance(escrowAddress))}, ` +
      `totalEscrowed ${eth(await escrow.totalEscrowed())}`
  );

  const end = {
    client: await p.getBalance(client.address),
    worker: await p.getBalance(worker.address),
  };
  const gas = { client: await gasPaid(client.address), worker: await gasPaid(worker.address) };
  const clientNet = end.client - start.client + gas.client;
  const workerNet = end.worker - start.worker + gas.worker;

  check(
    "client paid exactly the escrow amount plus its stake",
    clientNet === -(AMOUNT + STAKE),
    "-0.51 ETH (0.5 escrow + 0.01 stake), gas excluded",
    `${ethers.formatEther(clientNet)} ETH, gas ${ethers.formatEther(gas.client)} ETH`
  );
  check(
    "worker received the escrow amount minus its own stake",
    workerNet === AMOUNT - STAKE,
    "+0.49 ETH (0.5 escrow minus the 0.01 stake), gas excluded",
    `${ethers.formatEther(workerNet)} ETH, gas ${ethers.formatEther(gas.worker)} ETH`
  );

  const iface = new ethers.Interface(artifact("CovenantEscrow"));
  const seen = [];
  for (const { rc } of receipts) {
    for (const log of rc.logs) {
      try {
        const parsed = iface.parseLog(log);
        if (parsed) seen.push({ name: parsed.name, args: parsed.args });
      } catch {
        /* not an escrow event */
      }
    }
  }
  const names = seen.map((e) => e.name);
  const completed = seen.find((e) => e.name === "TaskCompleted");
  check(
    "the escrow emitted the expected events",
    ["TaskCreated", "TaskFunded", "TaskSubmitted", "TaskCompleted"].every((n) => names.includes(n)) &&
      completed?.args?.payout === AMOUNT,
    "TaskCreated, TaskFunded, TaskSubmitted, TaskCompleted(payout 0.5 ETH)",
    names.join(", ")
  );

  const repAfter = {
    client: Number((await identity.getAgent(client.address)).reputation),
    worker: Number((await identity.getAgent(worker.address)).reputation),
  };
  check(
    "worker reputation moves after a completed task",
    repAfter.worker > repBefore.worker,
    "worker reputation above 500 after completing work",
    `worker ${repBefore.worker} -> ${repAfter.worker}, client ${repBefore.client} -> ${repAfter.client}`
  );

  pass(
    "balances read back from chain",
    "client and worker deltas explained exactly by escrow + stake + gas",
    `client ${eth(start.client)} -> ${eth(end.client)}, worker ${eth(start.worker)} -> ${eth(end.worker)}`
  );
});
