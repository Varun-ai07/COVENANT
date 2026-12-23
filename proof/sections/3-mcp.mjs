/**
 * Section 3 — the MCP server as a real client uses it: stdio, tools/list, then
 * calls against the local chain, including a write.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { runSection, check, observe } from "../lib/checks.mjs";
import { ROOT, RPC_URL, addrs } from "../lib/chain.mjs";
import { contracts, wallets, register, taskRecord, STATUS } from "../lib/seed.mjs";

const SERVER = join(ROOT, "mcp", "dist", "index.js");
const CLIENT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // hardhat #1

await runSection("3. MCP server over stdio", async () => {
  const { escrow } = contracts();
  const { worker } = wallets();
  await register(worker);

  const home = mkdtempSync(join(tmpdir(), "proof-mcp-home-"));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [SERVER, "--stdio", "--no-auto-verify"],
    env: {
      PATH: process.env.PATH,
      HOME: home,
      BASE_SEPOLIA_RPC_URL: RPC_URL,
      PRIVATE_KEY: CLIENT_KEY,
      COVENANT_WALLET_MODE: "autonomous",
      // the CLI reads these; the MCP server has no equivalent
      COVENANT_IDENTITY_ADDRESS: addrs().identity,
      COVENANT_ESCROW_ADDRESS: addrs().escrow,
    },
    stderr: "pipe",
  });
  const serverLog = [];
  transport.stderr?.on("data", (d) => serverLog.push(String(d)));

  const client = new Client({ name: "proof", version: "1.0.0" }, { capabilities: {} });
  await client.connect(transport);

  const call = async (name, args) => {
    const res = await client.callTool({ name, arguments: args });
    const text = (res.content || []).map((c) => c.text ?? "").join("\n");
    return { isError: res.isError === true, text };
  };

  const tools = await client.listTools();
  check(
    "the server lists its tools over stdio",
    tools.tools.length >= 20,
    "at least 20 tools",
    `${tools.tools.length} tools`
  );

  const agent = await call("corven_agent", { action: "get", address: worker.address });
  const reputation = Number((agent.text.match(/Reputation:\s*(\d+)/) || [])[1]);
  check(
    "corven_agent reads a registered agent from the chain",
    reputation === 500,
    "Reputation: 500 for an agent registered with 0.01 ETH",
    `Reputation: ${Number.isNaN(reputation) ? "missing" : reputation} | ${agent.text.replace(/\s+/g, " ").slice(0, 160)}`
  );

  const match = await call("corven_match", { action: "find", capabilities: ["python"], limit: 5 });
  const candidates = Number((match.text.match(/Count:\s*(\d+)/) || [])[1]);
  check(
    "corven_match find discovers the registered worker",
    candidates >= 1,
    "at least 1 candidate",
    `Count: ${Number.isNaN(candidates) ? "missing" : candidates} | ${match.text.replace(/\s+/g, " ").slice(0, 160)}`
  );

  const countBefore = await escrow.taskCount();
  // The tool refuses to default a deadline, and it is right to: a default here
  // escrows money against terms the caller never set. The script supplies one.
  const { provider } = await import("../lib/chain.mjs");
  const deadline = Number((await provider().getBlock("latest")).timestamp) + 4200;
  const created = await call("corven_task", {
    action: "create",
    worker: worker.address,
    payment: "0.1",
    deadline,
    confirm: true,
    // The brief itself, not a bare label. Since the brief commitment landed, the
    // tool hashes a document's bytes: `brief` is the document, `briefPath` is a
    // file, and `descriptionHash` is a pointer it fetches first - a string that is
    // neither is refused rather than hashed blindly, which is the point of the
    // change. This used to pass "proof-task" and the tool hashed it as though it
    // were a brief.
    brief: "A task that proves the tool writes a task to the chain: create it, read it back, and settle it.",
  });
  const countAfter = await escrow.taskCount();
  check(
    "corven_task create writes a task to the chain",
    countAfter === countBefore + 1n,
    "taskCount increases by 1",
    `taskCount ${countBefore} -> ${countAfter} | ${created.text.replace(/\s+/g, " ").slice(0, 200)}`
  );

  const taskId = Number(countAfter);
  const read = await call("corven_task", { action: "get", taskId });
  const record = taskId > 0 ? await taskRecord(taskId) : null;
  check(
    "corven_task get returns the task it created",
    record !== null && read.text.includes(record.client.slice(0, 6)),
    "the task record with the client address",
    `${read.text.replace(/\s+/g, " ").slice(0, 200)}`
  );

  // A call that must fail: task 999999 does not exist.
  const missing = await call("corven_task", { action: "get", taskId: 999999 });
  check(
    "a failed tool call is reported as an error to the client",
    missing.isError,
    "isError: true when the task does not exist",
    `isError ${missing.isError} | ${missing.text.replace(/\s+/g, " ").slice(0, 160)}`
  );

  if (record) observe(`task ${taskId} status after the MCP write: ${STATUS[record.status]}`);

  await client.close();
});
