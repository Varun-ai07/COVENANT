/**
 * The MCP tool path, as a client uses it: stdio, tools/list, then a write and a
 * read against the same chain the rest of the harness uses. This is the seam that
 * broke before, so it runs on every pass.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ethers } from "ethers";
import { wallet } from "./lib/signers.mjs";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
let pass = 0, fail = 0;
const check = (ok, name, expected, actual) => {
  if (ok) pass++;
  else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}\t${name}\t${expected}\t${actual}`);
};
const link = (hash) => process.env.COVENANT_CHAIN_ID === "84532" ? `https://sepolia.basescan.org/tx/${hash}` : hash;

const clientSigner = wallet(1);
const worker = wallet(2);
const escrowAddr = process.env.PROOF_ESCROW;

const home = mkdtempSync(join(tmpdir(), "covenant-mcp-"));
const transport = new StdioClientTransport({
  command: process.execPath,
  args: [join(ROOT, "mcp", "dist", "index.js"), "--stdio", "--no-auto-verify"],
  env: {
    PATH: process.env.PATH,
    HOME: home,
    BASE_SEPOLIA_RPC_URL: process.env.PROOF_RPC_URL,
    PRIVATE_KEY: process.env.COVENANT_CLIENT_KEY || "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
    COVENANT_WALLET_MODE: "autonomous",
    COVENANT_IDENTITY_ADDRESS: process.env.PROOF_IDENTITY,
    COVENANT_ESCROW_ADDRESS: escrowAddr,
  },
  stderr: "pipe",
});
const log = [];
transport.stderr?.on("data", (d) => log.push(String(d)));

const mcp = new Client({ name: "standing-harness", version: "1.0.0" }, { capabilities: {} });
await mcp.connect(transport);
const call = async (name, args) => {
  const res = await mcp.callTool({ name, arguments: args });
  return { isError: res.isError === true, text: (res.content || []).map((c) => c.text ?? "").join("\n") };
};

const tools = await mcp.listTools();
check(tools.tools.length >= 20, "the MCP server lists its tools", "at least 20", `${tools.tools.length} tools`);

const head = await clientSigner.provider.getBlock("latest");
const chainDeadline = String(head.timestamp + 7200); // the chain may have been fast-forwarded
const before = Number(await new ethers.Contract(escrowAddr, ["function taskCount() view returns (uint256)"], clientSigner.provider).taskCount());
const created = await call("corven_task", {
  action: "create",
  worker: worker.address,
  payment: "0.05",
  deadline: chainDeadline,
  descriptionHash: ethers.id("harness"),
  confirm: true,
});
const after = Number(await new ethers.Contract(escrowAddr, ["function taskCount() view returns (uint256)"], clientSigner.provider).taskCount());
const txHash = (created.text.match(/0x[0-9a-f]{64}/) || [])[0];
check(after === before + 1 && !created.isError, "corven_task create writes a funded task on chain", "taskCount +1, no error", `taskCount ${before} -> ${after}${txHash ? ", " + link(txHash) : ""}; ${created.text.slice(0, 200).replace(/\n/g, " ")}`);

const got = await call("corven_task", { action: "get", taskId: after });
check(!got.isError && got.text.includes(worker.address.slice(0, 6)), "corven_task get reads the task back", "the task record with its worker", got.isError ? got.text.slice(0, 120) : "read back");

const missing = await call("corven_task", { action: "get", taskId: 999999 });
check(missing.isError, "a bad id is reported as an error, not a fake task", "isError true", missing.isError ? "isError true" : "no error");

await mcp.close();
console.log(`SUMMARY\t${pass} pass, ${fail} fail`);
process.exit(fail === 0 ? 0 : 1);
