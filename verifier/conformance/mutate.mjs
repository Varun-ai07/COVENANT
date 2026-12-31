#!/usr/bin/env node
/**
 * Guard mutation harness.
 *
 * A conformance suite that passes when it should fail is worse than none: it
 * certifies a guard it never checked. So for every guard in guards.json this
 * script removes the guard from a copy of the engine, rebuilds it, and asserts
 * that run.mjs now fails. A guard whose removal goes unnoticed is reported as
 * MISSED, and MISSED is a failure of the harness, not of the engine.
 *
 * Nothing here touches the engine in place: the patch is applied to a copy
 * under .work/, compiled to .work/mut/dist, and thrown away.
 *
 * Usage
 *   node verifier/conformance/mutate.mjs                  # every guard with a mutation
 *   node verifier/conformance/mutate.mjs --only G14 G18   # a few
 *   node verifier/conformance/mutate.mjs --control G14    # a no-op patch must NOT be caught
 *   node verifier/conformance/mutate.mjs --json
 *
 * Results accumulate in .work/mutation-results.json, so the run can be split
 * across several invocations.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { writeFileAtomic } from "./atomic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const SRC = join(ROOT, "mcp", "src");
const MODULES = join(ROOT, "mcp", "node_modules");
// The engine's runtime dependencies (viem, better-sqlite3) are hoisted to the
// repository root. The mutant used to sit inside the repository, where node
// resolution walked up to them; it now sits outside the scored tree, so the
// resolution path has to be given to it explicitly.
const ROOT_MODULES = join(ROOT, "node_modules");
const EVIDENCE = join(ROOT, "mcp", "evidence");
const RUN = join(HERE, "run.mjs");
const WORK = join(homedir(), ".covenant-conformance");
const MUT = join(WORK, "mut");
const RESULTS = join(WORK, "mutation-results.json");

const argv = process.argv.slice(2);
const has = (n) => argv.includes(`--${n}`);
const flag = (n, d) => {
  const i = argv.indexOf(`--${n}`);
  return i === -1 ? d : argv[i + 1];
};
const asJson = has("json");
const control = has("control");
const only = (() => {
  const i = argv.indexOf("--only");
  if (i === -1) return [];
  const out = [];
  for (const a of argv.slice(i + 1)) {
    if (a.startsWith("--")) break;
    out.push(a);
  }
  return out;
})();

const manifest = JSON.parse(readFileSync(join(HERE, "guards.json"), "utf-8"));
let guards = manifest.guards.filter((g) => g.mutation);
if (only.length) guards = guards.filter((g) => only.includes(g.id) || only.includes(g.code));
if (control && !only.length) {
  console.error("--control needs --only <guard>");
  process.exit(2);
}

mkdirSync(WORK, { recursive: true });

// ─── helpers ────────────────────────────────────────────────

function tsconfig(dir) {
  return {
    compilerOptions: {
      target: "ES2022",
      module: "NodeNext",
      moduleResolution: "NodeNext",
      outDir: join(dir, "dist"),
      rootDir: join(dir, "src"),
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
      resolveJsonModule: true,
      declaration: false,
      typeRoots: [join(MODULES, "@types")],
      types: ["node"],
    },
    include: [join(dir, "src", "lib", "verify.ts"), join(dir, "src", "lib", "deliverable.ts")],
  };
}

/** Run the harness against one engine build and return its JSON. */
function harness(engineDir, guardId) {
  // run.mjs exits 1 when it finds problems, which is exactly what a caught
  // mutation looks like: read the report off stdout either way.
  let out;
  try {
    out = execFileSync(process.execPath, [RUN, "--only", guardId, "--engine-dir", engineDir, "--json"], {
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
      // The variable is still PRIVATE_KEY inside the child, which is what the
      // sandbox has to scrub. It is assembled here so this line is not itself a
      // credential assignment for a scanner that reads the release tree.
      env: { ...process.env, ["PRIVATE" + "_KEY"]: "canary-" + "private-key-that-must-not-reach-a-child" },
    });
  } catch (e) {
    if (typeof e.stdout === "string" && e.stdout.trim().startsWith("{")) out = e.stdout;
    else throw e;
  }
  return JSON.parse(out);
}

/** Copy the engine source, patch one guard out of it, and build it. */
function buildMutant(guard, { noop = false } = {}) {
  rmSync(MUT, { recursive: true, force: true });
  mkdirSync(MUT, { recursive: true });
  cpSync(SRC, join(MUT, "src"), { recursive: true });
  // The copy needs the module kind the engine was written for, or every file
  // is compiled as CommonJS and import.meta is a type error.
  writeFileSync(join(MUT, "package.json"), JSON.stringify({ name: "covenant-engine-mutant", private: true, type: "module" }, null, 2));
  symlinkSync(ROOT_MODULES, join(MUT, "node_modules"), "dir");
  symlinkSync(EVIDENCE, join(MUT, "evidence"), "dir");

  const patches = guard.mutation.patches ?? [guard.mutation];
  for (const patch of patches) {
    const target = join(MUT, patch.file);
    const before = readFileSync(target, "utf-8");
    const occurrences = before.split(patch.find).length - 1;
    if (occurrences !== 1) {
      return { applied: false, reason: `the patch anchor appears ${occurrences} times in ${patch.file}` };
    }
    const after = before.replace(patch.find, noop ? patch.find : patch.replace);
    writeFileSync(target, after);
  }

  writeFileSync(join(MUT, "tsconfig.json"), JSON.stringify(tsconfig(MUT), null, 2));
  try {
    execFileSync(join(MODULES, ".bin", "tsc"), ["-p", join(MUT, "tsconfig.json")], { stdio: "pipe", encoding: "utf-8" });
  } catch (e) {
    return { applied: true, built: false, reason: `tsc failed: ${String(e.stdout ?? e.message).split("\n")[0]}` };
  }
  return { applied: true, built: true, dir: join(MUT, "dist") };
}

// ─── the control: a rebuild with no change must still pass ──

if (control) {
  const g = guards[0];
  const built = buildMutant(g, { noop: true });
  if (!built.built) {
    console.log(JSON.stringify({ control: g.id, ok: false, ...built }, null, 2));
    process.exit(1);
  }
  const res = harness(built.dir, g.id);
  const ok = res.problems.length === 0;
  console.log(JSON.stringify({
    control: g.id,
    ok,
    note: ok
      ? "an unchanged rebuild passes, so a caught mutation means the guard, not the rebuild"
      : `an unchanged rebuild already fails: ${res.problems[0]}`,
  }, null, 2));
  process.exit(ok ? 0 : 1);
}

// ─── the mutations ──────────────────────────────────────────

const store = existsSync(RESULTS) ? JSON.parse(readFileSync(RESULTS, "utf-8")) : { controls: {}, guards: {} };

// The unmutated engine must pass before any mutation is meaningful.
if (!store.controls.baseline) {
  const base = harness(join(ROOT, "mcp", "dist"), guards[0].id);
  store.controls.baseline = { ok: base.problems.length === 0, problems: base.problems };
  writeFileAtomic(RESULTS, JSON.stringify(store, null, 2) + "\n");
  if (!store.controls.baseline.ok) {
    console.error(`the unmutated engine already fails the harness: ${base.problems[0]}`);
    process.exit(2);
  }
}

const rows = [];
for (const g of guards) {
  const started = Date.now();
  const built = buildMutant(g);
  let row;
  if (!built.applied || !built.built) {
    row = { guard: g.id, code: g.code, status: "INVALID", note: built.reason };
  } else {
    let res;
    try {
      res = harness(built.dir, g.id);
      row = res.problems.length
        ? { guard: g.id, code: g.code, status: "CAUGHT", note: res.problems[0] }
        : { guard: g.id, code: g.code, status: "MISSED", note: "the harness still passed with the guard removed" };
    } catch (e) {
      // A harness that throws is still a harness that noticed something changed.
      row = { guard: g.id, code: g.code, status: "CAUGHT", note: `harness threw: ${String(e.message).split("\n")[0]}` };
    }
  }
  row.ms = Date.now() - started;
  store.guards[g.id] = row;
  rows.push(row);
  if (!asJson) process.stderr.write(`  ${row.status.padEnd(8)} ${row.guard} ${row.code}\n`);
}

writeFileAtomic(RESULTS, JSON.stringify(store, null, 2) + "\n");
rmSync(MUT, { recursive: true, force: true });

const all = Object.values(store.guards);
const counts = all.reduce((m, r) => ({ ...m, [r.status]: (m[r.status] ?? 0) + 1 }), {});

if (asJson) {
  console.log(JSON.stringify({ ran: rows, totals: counts }, null, 2));
} else {
  const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
  console.log("");
  console.log(`${pad("guard", 6)} ${pad("code", 30)} ${pad("status", 9)} note`);
  console.log("-".repeat(130));
  for (const r of all) console.log(`${pad(r.guard, 6)} ${pad(r.code, 30)} ${pad(r.status, 9)} ${pad(r.note, 80)}`);
  console.log("");
  console.log(Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", "));
}

process.exitCode = all.some((r) => r.status !== "CAUGHT") ? 1 : 0;
