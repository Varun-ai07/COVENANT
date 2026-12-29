/**
 * Section 4 — the CLI against the live node, compared with what the contracts
 * actually hold.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { ethers } from "ethers";
import { runSection, check, observe } from "../lib/checks.mjs";
import { ROOT, RPC_URL, addrs } from "../lib/chain.mjs";
import { contracts, wallets, register, createTask, submit, complete, taskRecord, STATUS } from "../lib/seed.mjs";

const CLI = join(ROOT, "cli", "dist", "index.js");
const CLIENT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // hardhat #1
const META = "0x" + "22".repeat(32);

function stripAnsi(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, "");
}

function runCli(args, env, timeoutMs = 90_000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let text = "";
    child.stdout.on("data", (d) => (text += d));
    child.stderr.on("data", (d) => (text += d));
    // the write commands prompt "Confirm? (y/N)"; the reads ignore stdin
    child.stdin.write("y\n");
    child.stdin.end();
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, text: stripAnsi(text) });
    });
  });
}

const field = (text, label) => {
  const m = text.match(new RegExp(`^\\s*${label}\\s+(.+)$`, "m"));
  return m ? m[1].trim() : "";
};

await runSection("4. CLI against the live node", async () => {
  const { p, identity, escrow } = contracts();
  const { client, worker } = wallets();
  await register(worker);

  const funded = await createTask({ client, worker, amountEth: "0.1", meta: "cli-1" });
  const completed = await createTask({ client, worker, amountEth: "0.2", meta: "cli-2" });
  await submit({ worker, taskId: completed.id });
  await complete({ client, taskId: completed.id, verifier: wallets().deployer, score: 85 });

  const onChain = {
    funded: await taskRecord(funded.id),
    completed: await taskRecord(completed.id),
  };
  observe(
    `on chain: task ${funded.id} is ${STATUS[onChain.funded.status]}, task ${completed.id} is ${STATUS[onChain.completed.status]}`
  );

  const env = {
    BASE_SEPOLIA_RPC_URL: RPC_URL,
    PRIVATE_KEY: CLIENT_KEY,
    COVENANT_IDENTITY_ADDRESS: addrs().identity,
    COVENANT_ESCROW_ADDRESS: addrs().escrow,
  };

  const reg = await runCli(["agent", "register", "--stake", "0.01", "--metadata", "0x" + "11".repeat(32)], env);
  const agentOnChain = await identity.getAgent(client.address);
  check(
    "covenant agent register writes the agent on chain",
    reg.code === 0 && agentOnChain.active,
    "exit 0 and an active agent at the CLI wallet",
    `exit ${reg.code}, active=${agentOnChain.active}, stake=${ethers.formatEther(agentOnChain.stake)} ETH`
  );

  const get = await runCli(["agent", "get", client.address], env);
  check(
    "covenant agent get prints the values the contract holds",
    field(get.text, "Stake") === "0.01 ETH" &&
      field(get.text, "Reputation") === "500" &&
      field(get.text, "Active") === "Yes",
    "Stake 0.01 ETH, Reputation 500, Active Yes",
    `Stake ${field(get.text, "Stake") || "missing"}, Reputation ${field(get.text, "Reputation") || "missing"}, ` +
      `Active ${field(get.text, "Active") || "missing"}`
  );

  const getFunded = await runCli(["task", "get", String(funded.id)], env);
  check(
    "covenant task get labels a Funded task correctly",
    field(getFunded.text, "Status") === "Funded",
    "Status Funded",
    `Status ${field(getFunded.text, "Status") || "missing"} (chain says ${STATUS[onChain.funded.status]})`
  );

  const getCompleted = await runCli(["task", "get", String(completed.id)], env);
  check(
    "covenant task get labels a Completed task correctly",
    field(getCompleted.text, "Status") === "Completed",
    "Status Completed",
    `Status ${field(getCompleted.text, "Status") || "missing"} (chain says ${STATUS[onChain.completed.status]})`
  );
  const amountShown = field(getCompleted.text, "Amount");
  check(
    "covenant task get prints the right amount",
    amountShown === "0.2 ETH",
    "Amount 0.2 ETH",
    `Amount ${amountShown || "missing"}`
  );

  // A date, not a timestamp: the CLI accepts either. It has to be a future date,
  // and a hardcoded one goes stale the day it arrives.
  //
  // Two days out, not one, and the arithmetic is why. The escrow's floor is
  // MIN_DEADLINE = 1 hours (contracts/contracts/v5/core/CovenantEscrow.sol:126),
  // enforced at :309 as `deadline < block.timestamp + MIN_DEADLINE`. A date
  // resolves to midnight UTC, so slicing the date part N days out gives a
  // deadline between N-1 and N days ahead depending on the hour the suite runs.
  // One day therefore gives between zero and twenty-four hours, which is under
  // the one-hour floor for any run between 23:00 and 00:00 UTC - that is the red
  // this check produced on 29 Dec, at 23:01 UTC, with "tomorrow" 59 minutes
  // away. Two days gives between twenty-four and forty-eight, which clears the
  // floor at every hour. The margin is above the worst case, not above the case
  // that happened to be run.
  const dateDeadline = new Date((Number((await p.getBlock("latest")).timestamp) + 2 * 86400) * 1000)
    .toISOString()
    .slice(0, 10);
  const dateCreate = await runCli(
    ["task", "create", "--worker", worker.address, "--amount", "0.1", "--deadline", dateDeadline, "--meta", META],
    env
  );
  check(
    "covenant task create accepts a date deadline",
    dateCreate.code === 0 && /Task created/.test(dateCreate.text),
    "exit 0 and a created task",
    `exit ${dateCreate.code}, deadline shown as "${field(dateCreate.text, "Deadline") || "missing"}", ` +
      `error: ${(dateCreate.text.match(/Error:.*$/m) || ["none"])[0].slice(0, 120)}`
  );

  const deadline = Number((await p.getBlock("latest")).timestamp) + 4200;
  const escrowBefore = await p.getBalance(await escrow.getAddress());
  const numericCreate = await runCli(
    ["task", "create", "--worker", worker.address, "--amount", "0.1", "--deadline", String(deadline), "--meta", META],
    env
  );
  const escrowAfter = await p.getBalance(await escrow.getAddress());
  check(
    "covenant task create locks the ETH it told the user about",
    numericCreate.code === 0 && escrowAfter - escrowBefore === ethers.parseEther("0.1"),
    "exit 0 and +0.1 ETH in escrow",
    `exit ${numericCreate.code}, escrow ${ethers.formatEther(escrowAfter - escrowBefore)} ETH, ` +
      `error: ${(numericCreate.text.match(/Error:.*$/m) || ["none"])[0].slice(0, 120)}`
  );

  const board = await runCli(["protocol", "leaderboard"], env);
  check(
    "covenant protocol leaderboard lists the registered agents",
    /0x[0-9a-fA-F]{4}/.test(board.text) && !/requires the full agent list/.test(board.text),
    "at least one agent row",
    `${board.text.replace(/\s+/g, " ").slice(0, 200)}`
  );

  const stats = await runCli(["protocol", "stats"], env);
  check(
    "covenant protocol stats counts the agents the contract holds",
    field(stats.text, "Total Agents") === String(await identity.totalAgents()),
    `Total Agents ${await identity.totalAgents()}`,
    `Total Agents ${field(stats.text, "Total Agents") || "missing"}`
  );
});
