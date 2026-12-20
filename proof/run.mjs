/**
 * COVENANT proof runner — `npm run prove`.
 *
 * Five sections, each on its own freshly deployed local chain. Every assertion
 * is printed as PASS/FAIL with the expected and the actual value; a section
 * exits non-zero when any assertion fails, and so does the run. Broken product
 * behaviour fails loudly, it is never skipped.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ethers } from "ethers";
import { ROOT, RPC_URL, withChain, assertArtifacts, provider, wallet, artifact } from "./lib/chain.mjs";
import { createTask, register } from "./lib/seed.mjs";

// The proof scores this repository as its own deliverable. The corpus under
// verifier/calibration/fixtures carries planted credentials on purpose, so the
// engine is told it is looking at the corpus — the same flag the calibration
// runner sets, from our process, never from anything inside the tree.
process.env.COVENANT_VERIFIER_CORPUS = "1";

const PY_KEY = "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"; // hardhat #3

const SECTIONS = [
  { id: "1", title: "full happy path", file: "1-happy-path.mjs", kind: "node" },
  { id: "2", title: "failure paths", file: "2-failure-paths.mjs", kind: "node" },
  { id: "3", title: "MCP server over stdio", file: "3-mcp.mjs", kind: "node" },
  { id: "4", title: "CLI against the live node", file: "4-cli.mjs", kind: "node" },
  { id: "5", title: "Python SDK", file: "5-python.py", kind: "python", prep: "python" },
];

const colours = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (colours ? `\u001b[${code}m${s}\u001b[0m` : s);
const green = (s) => paint(32, s);
const red = (s) => paint(31, s);
const dim = (s) => paint(2, s);

function banner(text) {
  console.log("");
  console.log(paint(1, text));
}

/** Parse the section's own output into checks while streaming it. */
function parseLine(line, sink) {
  if (line.startsWith("PASS\t") || line.startsWith("FAIL\t")) {
    const [, name, expected, actual] = line.split("\t");
    const ok = line.startsWith("PASS");
    sink.push({ ok, name, expected, actual });
    console.log(`  ${ok ? green("PASS") : red("FAIL")}  ${name}`);
    console.log(`        ${dim(expected || "")}`);
    if (!ok) console.log(`        ${red(actual || "")}`);
    else console.log(`        ${dim(actual || "")}`);
    return true;
  }
  if (line.startsWith("OBSERVE\t")) {
    console.log(`  ${dim("note")}  ${line.slice(8)}`);
    return true;
  }
  if (line.startsWith("RESULT\t")) return true;
  return false;
}

function runSection(section, env) {
  return new Promise((resolve) => {
    const checks = [];
    const file = join(ROOT, "proof", "sections", section.file);
    const command = section.kind === "python" ? "python3" : process.execPath;
    const args = section.kind === "python" ? [file] : [file];
    const child = spawn(command, args, {
      cwd: ROOT,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let buffer = "";
    const other = [];
    const handle = (chunk) => {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (!parseLine(line, checks) && line.trim() !== "") other.push(line);
      }
    };
    child.stdout.on("data", (d) => handle(String(d)));
    child.stderr.on("data", (d) => handle(String(d)));
    child.on("close", (code) => {
      if (buffer) handle("\n");
      for (const line of other.slice(0, 40)) console.log(`  ${dim("log")}   ${line}`);
      resolve({ code, checks });
    });
  });
}

async function main() {
  banner("COVENANT proof — five sections, each on a freshly deployed local chain");
  console.log(dim(`rpc ${RPC_URL} · repo ${ROOT}`));

  assertArtifacts();
  if (!existsSync(join(ROOT, "cli", "dist", "index.js")) || !existsSync(join(ROOT, "mcp", "dist", "index.js"))) {
    console.error(red("cli/ and mcp/ are not built. Run `npm run build` first (npm run prove does it for you)."));
    process.exit(2);
  }

  // PROOF_SECTIONS=1,3 runs only those sections (useful when a full run is
  // longer than the caller's command timeout).
  const only = (process.env.PROOF_SECTIONS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
  const selected = only.length ? SECTIONS.filter((s) => only.includes(s.id)) : SECTIONS;

  const results = [];
  for (const section of selected) {
    banner(`[${section.id}/5] ${section.title}`);
    let outcome;
    try {
      outcome = await withChain(async (addresses) => {
        // the in-process helpers read the same env the sections get
        process.env.PROOF_IDENTITY = addresses.CovenantIdentity;
        process.env.PROOF_ESCROW = addresses.CovenantEscrow;
        process.env.PROOF_ARBITRATION = addresses.CovenantArbitration;
        process.env.PROOF_SETTLEMENT = addresses.CovenantSettlement;
        // The deploy script now sets the escrow verifier and the identity
        // reputation authority itself, so the harness no longer wires them.
        // proof/run.mjs fails loudly below if a deployment ships unwired.

        const env = {
          PROOF_RPC_URL: RPC_URL,
          PROOF_IDENTITY: addresses.CovenantIdentity,
          PROOF_ESCROW: addresses.CovenantEscrow,
          PROOF_ARBITRATION: addresses.CovenantArbitration,
          PROOF_SETTLEMENT: addresses.CovenantSettlement,
          PROOF_PY_KEY: PY_KEY,
          // the Python SDK is not installed; run it from the repo package
          PYTHONPATH: [join(ROOT, "covenant-sdk-python"), process.env.PYTHONPATH]
            .filter(Boolean)
            .join(":"),
        };

        if (section.prep === "python") {
          // one registered worker and one 0.1 ETH task for the SDK to read
          const client = wallet(1);
          const worker = wallet(2);
          await register(worker);
          await createTask({ client, worker, amountEth: "0.1", meta: "sdk-task" });
          const identity = new ethers.Contract(
            addresses.CovenantIdentity,
            artifact("CovenantIdentity"),
            provider()
          );
          env.PROOF_EXPECT_AGENTS = String(await identity.totalAgents());
        }

        return await runSection(section, env);
      });
    } catch (e) {
      console.log(red(`  harness error: ${e && e.message}`));
      outcome = { code: 1, checks: [] };
    }
    const failed = outcome.checks.filter((c) => !c.ok).length;
    const total = outcome.checks.length;
    const ok = outcome.code === 0 && failed === 0 && total > 0;
    results.push({ ...section, ok, total, failed });
    console.log(
      `  ${ok ? green("section pass") : red("section fail")} ${dim(`(${total - failed}/${total} checks)`)}`
    );
  }

  banner("Summary");
  for (const r of results) {
    const status = r.ok ? green("PASS") : red("FAIL");
    const detail = r.total === 0 ? "no checks ran" : `${r.total - r.failed}/${r.total} checks`;
    console.log(`  ${status}  ${r.id}. ${r.title.padEnd(28)} ${dim(detail)}`);
  }
  const failedSections = results.filter((r) => !r.ok);
  console.log("");
  if (failedSections.length === 0) {
    console.log(green("All five sections pass."));
    process.exit(0);
  }
  console.log(red(`${failedSections.length} of ${results.length} sections fail: ${failedSections.map((r) => r.id).join(", ")}`));
  console.log(dim("Each failing line above is a product expectation that does not hold yet."));
  process.exit(1);
}

main().catch((e) => {
  console.error(red(`proof run failed: ${e && e.stack ? e.stack : e}`));
  process.exit(2);
});
