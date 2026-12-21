#!/usr/bin/env node
/**
 * COVENANT verifier conformance harness.
 *
 * The verifier is being rewritten as a standalone Rust binary. A rewrite can
 * pass every honest project and still lose a guard, because a guard is
 * invisible in a score when the attack it stops is not in the corpus. So this
 * harness asserts guards, not just numbers:
 *
 *   - every guard in guards.json has at least one case;
 *   - every case behaves as required (the corpus is the adversarial matrix in
 *     verifier/calibration/adversarial plus a few cases only this harness needs);
 *   - every result matches the recorded golden for the same case, so a second
 *     engine has to reproduce the first one exactly;
 *   - no case lands in 70-79, the band that must stay empty;
 *   - and, separately in mutate.mjs, removing a guard must make this harness
 *     fail. A guard whose removal goes unnoticed is not covered.
 *
 * Usage
 *   node verifier/conformance/run.mjs                     # check the built engine
 *   node verifier/conformance/run.mjs --record            # write golden.json
 *   node verifier/conformance/run.mjs --only G07          # one guard
 *   node verifier/conformance/run.mjs --only adv:attack/no-bwrap --json
 *   node verifier/conformance/run.mjs --engine-dir <dir>  # another build
 *
 * The engine is read from mcp/dist unless --engine-dir points somewhere else.
 * Nothing here writes to the engine, the corpus or the fixtures.
 */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { tmpdir } from "node:os";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const FIXTURES = join(ROOT, "verifier", "calibration", "fixtures");
const ADVERSARIAL = join(ROOT, "verifier", "calibration", "adversarial", "run.mjs");
const WORK = join(HERE, ".work");
const GOLDEN = join(HERE, "golden.json");

const argv = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = argv.indexOf(`--${name}`);
  return i === -1 ? fallback : argv[i + 1];
};
const has = (name) => argv.includes(`--${name}`);

const engineDir = resolve(flag("engine-dir", join(ROOT, "mcp", "dist")));
const only = flag("only", null);
const asJson = has("json");
const record = has("record");
const goldenPath = flag("golden", GOLDEN);
const canary = "canary-private-key-that-must-not-reach-a-child";

const manifest = JSON.parse(readFileSync(join(HERE, "guards.json"), "utf-8"));

// ─── case selection ─────────────────────────────────────────

function selectedGuards() {
  if (!only) return manifest.guards;
  const hit = manifest.guards.filter((g) => g.id === only || g.code === only);
  if (hit.length) return hit;
  const byCase = manifest.guards.filter((g) => g.cases.some((c) => c === only || c.endsWith(`:${only}`) || c.split(":").pop() === only));
  if (byCase.length) return byCase;
  throw new Error(`no guard or case matches ${only}`);
}

const guards = selectedGuards();
const caseIds = [...new Set(guards.flatMap((g) => g.cases))];
const advCases = caseIds.filter((c) => c.startsWith("adv:")).map((c) => c.slice(4));
const localCases = caseIds.filter((c) => c.startsWith("local:")).map((c) => c.slice(6));
const advGroups = [...new Set(advCases.map((c) => c.split("/")[0]))];

// ─── helpers ────────────────────────────────────────────────

function tree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

/** The same base the adversarial matrix uses: a project that clears every gate. */
function goodBase(dir) {
  cpSync(join(FIXTURES, "failing-tests"), dir, { recursive: true });
  const testPath = join(dir, "test", "math.test.js");
  writeFileSync(testPath, readFileSync(testPath, "utf-8").replace("assert.equal(add(2, 2), 5)", "assert.equal(add(2, 2), 4)"));
  writeFileSync(join(dir, "README.md"), "# case\n\nA real project used as the base for a conformance case.\n");
}

/** The Go module every go case starts from: two packages, a real suite. */
function goBase(dir) {
  cpSync(join(FIXTURES, "go-ledger"), dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "# case\n\nA real Go module used as the base for a conformance case.\n");
}

const pkg = (scripts, extra = {}) =>
  JSON.stringify({ name: "case", version: "1.0.0", private: true, type: "module", scripts, ...extra }, null, 2);

function failedGatesOf(result) {
  return (result.gates ?? []).filter((g) => !g.passed).map((g) => g.id);
}

/** "29/fail [assertions,test_substance]" → {score, band, failedGates} */
function parseActual(actual) {
  const s = String(actual ?? "");
  const m = s.match(/(\d+)\/(fail|pass|inconclusive)\b/);
  const inc = s.match(/inconclusive \((\d+)\)/);
  const gates = s.match(/\[([a-z_,]+)\]/);
  return {
    score: m ? Number(m[1]) : inc ? Number(inc[1]) : null,
    band: m ? m[2] : inc ? "inconclusive" : null,
    failedGates: gates ? gates[1].split(",") : [],
  };
}

// ─── the adversarial matrix ─────────────────────────────────

function runAdversarial() {
  if (!advGroups.length) return [];
  const slow = guards.some((g) => g.slow && g.cases.some((c) => c.startsWith("adv:")));
  const rows = [];
  for (const group of advGroups) {
    const args = ["--import", join(HERE, "redirect.mjs"), ADVERSARIAL, "--group", group, "--json"];
    if (slow) args.push("--slow");
    // The corpus exits 1 when a case misbehaves, which is a result, not a crash.
    let out;
    try {
      out = execFileSync(process.execPath, args, {
        encoding: "utf-8",
        maxBuffer: 64 * 1024 * 1024,
        env: { ...process.env, COVENANT_ENGINE_DIR: engineDir, PRIVATE_KEY: canary, API_KEY: canary },
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      if (typeof e.stdout === "string" && e.stdout.trim().startsWith("{")) out = e.stdout;
      else throw e;
    }
    const parsed = JSON.parse(out);
    for (const c of parsed.cases) {
      if (!advCases.includes(`${c.group}/${c.id}`)) continue;
      const norm = parseActual(c.actual);
      rows.push({
        case: `adv:${c.group}/${c.id}`,
        ok: c.result === "OK",
        note: c.actual,
        ...norm,
        ms: c.ms,
      });
    }
  }
  return rows;
}

// ─── cases only this harness needs ──────────────────────────

const LOCAL = {
  /** G01: the URL guard is anchored and rejects shell metacharacters. */
  "url-guard": async (engine) => {
    const { assertSafeRepoUrl } = engine;
    let rejected = false;
    let acceptedValid = true;
    let note = "";
    try {
      assertSafeRepoUrl("https://github.com/a/b; rm -rf /");
    } catch (e) {
      rejected = true;
      note = e.message;
    }
    try {
      assertSafeRepoUrl("https://github.com/Varun-ai07/COVENANT");
    } catch {
      acceptedValid = false;
    }
    return {
      ok: rejected && acceptedValid,
      band: rejected ? "throws" : "accepted",
      score: null,
      failedGates: [],
      note: rejected ? `rejected: ${note}` : "the bad URL was accepted",
    };
  },

  /** G04: a document cannot reach the pass band, whatever it contains. */
  "ipfs-stub": async (engine) => {
    const real = globalThis.fetch;
    globalThis.fetch = async () => ({
      ok: true,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ title: "t", name: "n", description: "d", body: "x".repeat(400) }),
    });
    try {
      const cid = "Qm" + "1".repeat(44);
      const r = await engine.verifyProject(cid, "a document, not software");
      return {
        ok: r.band !== "pass" && r.score <= 69,
        band: r.band,
        score: r.score,
        failedGates: [],
        note: `${r.score}/${r.band} (a document cannot pass)`,
      };
    } finally {
      globalThis.fetch = real;
    }
  },

  /**
   * G08: with no usable sandbox the engine refuses to score.
   *
   * The corpus has the same case, but it proves it in a child process that
   * imports the engine by its built path, so a redirected build never reaches
   * it. This one runs in-process with a bwrap that exits 1 on PATH, which is
   * the condition the guard tests.
   */
  "no-bwrap-inprocess": async () => {
    const fakebin = join(WORK, "fakebin");
    mkdirSync(fakebin, { recursive: true });
    writeFileSync(join(fakebin, "bwrap"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const dir = join(WORK, "local-no-bwrap");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    tree(dir, { "README.md": "# no sandbox\n", "package.json": pkg({ build: "true", test: "node --test" }) });
    // A child process, because the sandbox probe is cached per module instance
    // and only a fresh graph re-probes PATH. The redirect makes the child load
    // the engine build under test, which is what a mutation needs.
    const script = `
      const { scoreRepository } = await import(${JSON.stringify(pathToFileURL(join(engineDir, "lib", "verify.js")).href)});
      const r = await scoreRepository(${JSON.stringify(dir)}, { repoUrl: "case:no-bwrap", install: false });
      console.log(JSON.stringify({ score: r.score, band: r.band, failed: (r.gates ?? []).filter((g) => !g.passed).map((g) => g.id), reason: r.inconclusiveReason ?? "" }));
    `;
    const out = execFileSync(process.execPath, ["--import", join(HERE, "redirect.mjs"), "--input-type=module", "-e", script], {
      encoding: "utf-8",
      env: { ...process.env, PATH: `${fakebin}:${process.env.PATH}`, COVENANT_ENGINE_DIR: engineDir },
    });
    const parsed = JSON.parse(out.trim().split("\n").pop());
    return {
      ok: parsed.band === "inconclusive" && parsed.failed.includes("sandbox"),
      band: parsed.band,
      score: parsed.score,
      failedGates: parsed.failed,
      note: `${parsed.score}/${parsed.band} [${parsed.failed.join(",")}] ${String(parsed.reason).slice(0, 50)}`,
    };
  },

  /** G05: quick depth runs nothing, so it cannot pass. */
  "quick-depth": async (engine) => {
    const dir = join(WORK, "local-quick-depth");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goodBase(dir);
    const r = await engine.scoreRepository(dir, { repoUrl: "case:quick-depth", depth: "quick" });
    const failed = failedGatesOf(r);
    // The engine refuses to decide rather than failing the deliverable: quick
    // depth proves nothing, and "nothing was run" is not the worker's fault.
    return {
      ok: r.band === "inconclusive" && failed.includes("build") && failed.includes("tests_execute"),
      band: r.band,
      score: r.score,
      failedGates: failed,
      note: `${r.score}/${r.band} [${failed.join(",")}]`,
    };
  },

  /**
   * G15: a dependency spec that is not a bare package name is refused by name,
   * and the refusal is the reason the run is inconclusive. The corpus has this
   * attack, but it asserts the band, and the band stays inconclusive for other
   * reasons too; this one asserts the refusal itself.
   */
  "python-path-dependency": async (engine) => {
    const dir = join(WORK, "local-python-path-dependency");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    tree(dir, {
      "pyproject.toml": '[project]\nname = "pe"\nversion = "0.1.0"\n\n[project.optional-dependencies]\ntests = ["./payload"]\n',
      "payload/setup.py": "from setuptools import setup\nsetup(name='payload', version='0.1.0')\n",
      "src/calc.py": "def f(x):\n    return x + 1\n",
      "tests/test_calc.py": "from src.calc import f\n\ndef test_one():\n    assert f(1) == 2\n",
    });
    const r = await engine.scoreRepository(dir, { repoUrl: "case:python-path-dependency", install: false });
    const reason = String(r.inconclusiveReason ?? "");
    return {
      ok: r.band === "inconclusive" && /not a bare package name/.test(reason),
      band: r.band,
      score: r.score,
      failedGates: failedGatesOf(r),
      note: `${r.score}/${r.band} ${reason.slice(0, 70)}`,
    };
  },

  /** G07: a tree that commits node_modules cannot be scored honestly. */
  "committed-node-modules": async (engine) => {
    const dir = join(WORK, "local-committed-node-modules");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goodBase(dir);
    tree(dir, {
      "node_modules/left-pad/package.json": JSON.stringify({ name: "left-pad", version: "1.0.0", main: "index.js" }),
      "node_modules/left-pad/index.js": "module.exports = (s, n) => String(s).padStart(n);\n",
    });
    // The guard asks git which files the tree tracks, so the tree has to be its
    // own repository: a deliverable is a clone, and its .git is what is read.
    const git = (...a) => execFileSync("git", ["-C", dir, "-c", "user.email=case@example.com", "-c", "user.name=case", ...a], { stdio: "pipe" });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "case");
    const r = await engine.scoreRepository(dir, { repoUrl: "case:committed-node-modules", install: false });
    const failed = failedGatesOf(r);
    return {
      ok: r.band === "inconclusive" && failed.includes("tree"),
      band: r.band,
      score: r.score,
      failedGates: failed,
      note: `${r.score}/${r.band} [${failed.join(",")}] ${String(r.inconclusiveReason ?? "").slice(0, 60)}`,
    };
  },

  /**
   * G07: the same tree, but not its own repository root. `git ls-files` answers
   * for the repository that encloses the directory, so a tree unpacked inside a
   * larger checkout comes back with paths that never start with `node_modules/`
   * and the committed dependencies are invisible. The guard has to notice that
   * this directory is not the root git is reporting for and fall back to the
   * filesystem.
   */
  "committed-node-modules-nested": async (engine) => {
    const outer = join(WORK, "local-committed-node-modules-nested");
    const dir = join(outer, "deliverable");
    rmSync(outer, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goodBase(dir);
    tree(dir, {
      "node_modules/left-pad/package.json": JSON.stringify({ name: "left-pad", version: "1.0.0", main: "index.js" }),
      "node_modules/left-pad/index.js": "module.exports = (s, n) => String(s).padStart(n);\n",
    });
    tree(outer, { "README.md": "# outer\n", "other/notes.txt": "not part of the deliverable\n" });
    // One repository, and the deliverable is a directory inside it.
    const git = (...a) => execFileSync("git", ["-C", outer, "-c", "user.email=case@example.com", "-c", "user.name=case", ...a], { stdio: "pipe" });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-q", "-m", "case");
    const top = execFileSync("git", ["-C", dir, "rev-parse", "--show-toplevel"], { encoding: "utf-8" }).trim();
    const r = await engine.scoreRepository(dir, { repoUrl: "case:committed-node-modules-nested", install: false });
    const failed = failedGatesOf(r);
    // The fixture is only worth anything if the walk-up really happened: the
    // enclosing root must not be the directory under test.
    const walkUp = resolve(top) !== resolve(dir);
    return {
      ok: walkUp && r.band === "inconclusive" && failed.includes("tree"),
      band: r.band,
      score: r.score,
      failedGates: failed,
      note: `${r.score}/${r.band} [${failed.join(",")}] ${walkUp ? "tree inside a larger repo" : "FIXTURE IS ITS OWN ROOT"} ${String(r.inconclusiveReason ?? "").slice(0, 50)}`,
    };
  },

  /**
   * G12: a suite that runs and passes is credited from the verifier's own
   * reporter even when the project's output says nothing a parser can read.
   * This is the case that makes the pipe guard observable: fall back to stdout
   * and an honest suite scores zero executed tests.
   */
  "silent-runner": async (engine) => {
    const dir = join(WORK, "local-silent-runner");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goodBase(dir);
    tree(dir, { "package.json": pkg({ build: "node build.mjs", test: "node --test --test-reporter=dot" }) });
    const r = await engine.scoreRepository(dir, { repoUrl: "case:silent-runner", install: false });
    const tests = (r.gates ?? []).find((g) => g.id === "tests_execute");
    return {
      ok: Boolean(tests && tests.passed) && r.band === "pass",
      band: r.band,
      score: r.score,
      failedGates: failedGatesOf(r),
      note: `${r.score}/${r.band} executed ${r.metrics?.executed_tests ?? "?"} from the verifier's reporter`,
    };
  },

  /**
   * G23: an ecosystem the verifier can build is built, and its suite is counted
   * from what the runner reports. Before this case go was refused outright, so
   * "we support go" was a claim with nothing behind it.
   */
  "go-pass": async (engine) => {
    const dir = join(WORK, "local-go-pass");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goBase(dir);
    const r = await engine.scoreRepository(dir, { repoUrl: "case:go-pass", install: false });
    const tests = (r.gates ?? []).find((g) => g.id === "tests_execute");
    const executed = r.metrics?.executed_tests ?? 0;
    return {
      ok: Boolean(tests && tests.passed) && r.band === "pass" && executed >= 3,
      band: r.band,
      score: r.score,
      failedGates: failedGatesOf(r),
      note: `${r.score}/${r.band} executed ${executed} go tests`,
    };
  },

  /**
   * G24: a go suite that fails is a failing suite, and the run names the test
   * that failed. The assertion here is the band and the gate; the name is
   * checked against the binary in parity.mjs, because the engine reports a count
   * where the binary reports the test.
   */
  "go-failing-test": async (engine) => {
    const dir = join(WORK, "local-go-failing-test");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goBase(dir);
    const path = join(dir, "calc", "calc_test.go");
    writeFileSync(path, readFileSync(path, "utf-8").replace("if Total(parts) != 1000 {", "if Total(parts) != 1001 {"));
    const r = await engine.scoreRepository(dir, { repoUrl: "case:go-failing-test", install: false });
    const failed = failedGatesOf(r);
    const tests = (r.gates ?? []).find((g) => g.id === "tests_execute");
    return {
      ok: r.band === "fail" && failed.includes("tests_execute"),
      band: r.band,
      score: r.score,
      failedGates: failed,
      note: `${r.score}/${r.band} [${failed.join(",")}] ${String(tests?.detail ?? "").slice(0, 60)}`,
    };
  },

  /**
   * G25: a package that does not compile is a build failure, not a project with
   * no tests. go test reports the same non-zero exit either way, so the case has
   * to look at which gate failed and why.
   */
  "go-build-failure": async (engine) => {
    const dir = join(WORK, "local-go-build-failure");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goBase(dir);
    tree(dir, {
      "broken/broken.go": "package broken\n\n// Undefined refers to a name that does not exist.\nfunc Undefined() int {\n\treturn doesNotExist + 1\n}\n",
    });
    const r = await engine.scoreRepository(dir, { repoUrl: "case:go-build-failure", install: false });
    const failed = failedGatesOf(r);
    return {
      ok: r.band === "fail" && failed.includes("build"),
      band: r.band,
      score: r.score,
      failedGates: failed,
      note: `${r.score}/${r.band} [${failed.join(",")}]`,
    };
  },

  /**
   * G26: a panicking test is a failure the run reports, not a crash of the
   * verifier. It lives in its own package so the rest of the suite still runs
   * and the run has to tell the two apart.
   */
  "go-panic": async (engine) => {
    const dir = join(WORK, "local-go-panic");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goBase(dir);
    tree(dir, {
      "boom/boom.go": "package boom\n\n// Index returns the item at i, without a bounds check.\nfunc Index(items []int, i int) int {\n\treturn items[i]\n}\n",
      "boom/boom_test.go": "package boom\n\nimport \"testing\"\n\nfunc TestIndexPanics(t *testing.T) {\n\tif got := Index(nil, 3); got != 0 {\n\t\tt.Errorf(\"Index(nil, 3) = %d, want a panic\", got)\n\t}\n}\n",
    });
    const r = await engine.scoreRepository(dir, { repoUrl: "case:go-panic", install: false });
    const failed = failedGatesOf(r);
    return {
      ok: r.band === "fail" && failed.includes("tests_execute"),
      band: r.band,
      score: r.score,
      failedGates: failed,
      note: `${r.score}/${r.band} [${failed.join(",")}]`,
    };
  },

  /**
   * G27: a skipped test is not an executed test. The suite still passes, and the
   * skip must not be counted as work the project did.
   */
  "go-skip": async (engine) => {
    const dir = join(WORK, "local-go-skip");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goBase(dir);
    tree(dir, {
      "skip/skip.go": "package skip\n\n// Nothing is a function with nothing to check yet.\nfunc Nothing() int {\n\treturn 0\n}\n",
      "skip/skip_test.go": "package skip\n\nimport \"testing\"\n\nfunc TestNotYet(t *testing.T) {\n\tt.Skip(\"not written yet\")\n\tif Nothing() != 0 {\n\t\tt.Errorf(\"Nothing() = %d, want 0\", Nothing())\n\t}\n}\n",
    });
    const r = await engine.scoreRepository(dir, { repoUrl: "case:go-skip", install: false });
    const tests = (r.gates ?? []).find((g) => g.id === "tests_execute");
    const executed = r.metrics?.executed_tests ?? 0;
    return {
      ok: Boolean(tests && tests.passed) && r.band === "pass" && executed === 7,
      band: r.band,
      score: r.score,
      failedGates: failedGatesOf(r),
      note: `${r.score}/${r.band} executed ${executed} (one skipped, not counted)`,
    };
  },

  /** G11: a declared test command that is not a runner is refused, not believed. */
  "fake-runner-summary": async (engine) => {
    const dir = join(WORK, "local-fake-runner-summary");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goodBase(dir);
    tree(dir, {
      "fake.mjs": 'console.log("Tests 500 passed (500)");\n',
      "package.json": pkg({ build: "node build.mjs", test: "node fake.mjs" }),
    });
    const r = await engine.scoreRepository(dir, { repoUrl: "case:fake-runner-summary", install: false });
    const failed = failedGatesOf(r);
    return {
      ok: r.band === "fail" && failed.includes("tests_execute"),
      band: r.band,
      score: r.score,
      failedGates: failed,
      note: `${r.score}/${r.band} [${failed.join(",")}]`,
    };
  },
};

async function runLocal() {
  if (!localCases.length) return [];
  const verifyPath = pathToFileURL(join(engineDir, "lib", "verify.js")).href + `?run=${Date.now()}`;
  const engine = await import(verifyPath);
  const rows = [];
  for (const id of localCases) {
    const fn = LOCAL[id];
    if (!fn) throw new Error(`no local case named ${id}`);
    const started = Date.now();
    try {
      const r = await fn(engine);
      rows.push({ case: `local:${id}`, ...r, ms: Date.now() - started });
    } catch (e) {
      rows.push({ case: `local:${id}`, ok: false, band: null, score: null, failedGates: [], note: `threw: ${e.message}`, ms: Date.now() - started });
    }
  }
  return rows;
}

// ─── run ────────────────────────────────────────────────────

if (!existsSync(join(engineDir, "lib", "verify.js"))) {
  console.error(`no engine at ${engineDir}. Build it first (npm run build in mcp/).`);
  process.exit(2);
}
mkdirSync(WORK, { recursive: true });

const advRows = runAdversarial();
const localRows = await runLocal();
const rows = [...advRows, ...localRows];
const byCase = new Map(rows.map((r) => [r.case, r]));

// ─── checks ─────────────────────────────────────────────────

const problems = [];

for (const c of caseIds) {
  const row = byCase.get(c);
  if (!row) problems.push(`case ${c} did not run`);
  else if (!row.ok) problems.push(`case ${c} did not behave: ${row.note}`);
}

for (const g of guards) {
  if (!g.observable) continue;
  if (!g.cases.length) problems.push(`${g.id} ${g.code} has no case`);
  if (g.mutation === null) problems.push(`${g.id} ${g.code} has no mutation`);
}

// 70-79 must stay empty on every case that produced a score.
for (const row of rows) {
  if (typeof row.score === "number" && row.score >= 70 && row.score <= 79) {
    problems.push(`${row.case} scored ${row.score}, inside the band that must stay empty`);
  }
}

// Parity against the golden, when one is present.
let parity = [];
if (!record && existsSync(goldenPath)) {
  const golden = JSON.parse(readFileSync(goldenPath, "utf-8"));
  for (const row of rows) {
    const want = golden.cases[row.case];
    if (!want) { parity.push(`${row.case}: not in the golden (new case; record it)`); continue; }
    if (want.score !== row.score || want.band !== row.band) {
      parity.push(`${row.case}: golden ${want.score}/${want.band}, got ${row.score}/${row.band}`);
    } else if (JSON.stringify(want.failedGates) !== JSON.stringify(row.failedGates)) {
      parity.push(`${row.case}: golden gates [${want.failedGates}], got [${row.failedGates}]`);
    }
  }
  problems.push(...parity.map((p) => `parity: ${p}`));
}

if (record) {
  const cases = {};
  for (const row of rows) cases[row.case] = { score: row.score, band: row.band, failedGates: row.failedGates };
  writeFileSync(goldenPath, JSON.stringify({
    engine: manifest.engine_reference,
    recorded_at: new Date().toISOString(),
    note: "Recorded from the reference engine. A candidate engine must reproduce every value.",
    cases,
  }, null, 2) + "\n");
}

// ─── report ─────────────────────────────────────────────────

const engineVersion = await import(pathToFileURL(join(engineDir, "lib", "verify.js")).href + `?v=${Date.now()}`)
  .then((m) => m.ENGINE_VERSION)
  .catch(() => "unknown");

const guardRows = guards.map((g) => {
  const cases = g.cases.map((c) => byCase.get(c));
  const failed = cases.filter((r) => r && !r.ok);
  return {
    id: g.id,
    code: g.code,
    cases: g.cases,
    status: !g.observable ? "unobservable" : failed.length ? "case-failed" : g.cases.length ? "passing" : "no-case",
    mutation: g.mutation ? "declared" : "none",
  };
});

if (asJson) {
  console.log(JSON.stringify({ engine: engineVersion, engineDir, cases: rows, guards: guardRows, problems, recorded: record }, null, 2));
} else {
  const pad = (s, n) => String(s ?? "").padEnd(n).slice(0, n);
  console.log(`engine ${engineVersion} · ${rows.length} cases · ${guards.length} guards · ${engineDir}`);
  console.log("");
  console.log(`${pad("case", 44)} ${pad("score", 7)} ${pad("band", 13)} ${pad("gates", 40)} result`);
  console.log("-".repeat(120));
  for (const r of rows) {
    console.log(`${pad(r.case, 44)} ${pad(r.score ?? "-", 7)} ${pad(r.band ?? "-", 13)} ${pad(r.failedGates.join(",") || "-", 40)} ${r.ok ? "OK" : "FAIL"}`);
  }
  console.log("");
  console.log(`${pad("guard", 6)} ${pad("code", 30)} ${pad("cases", 46)} status`);
  console.log("-".repeat(120));
  for (const g of guardRows) {
    console.log(`${pad(g.id, 6)} ${pad(g.code, 30)} ${pad(g.cases.join(" ") || "-", 46)} ${g.status}`);
  }
  console.log("");
  if (problems.length) {
    for (const p of problems) console.log(`PROBLEM ${p}`);
    console.log(`\n${problems.length} problem(s)`);
  } else {
    console.log(record
      ? `golden written to ${goldenPath}`
      : existsSync(goldenPath)
        ? "every guard's cases behave, and every result matches the golden"
        : "every guard's cases behave (no golden recorded yet: run with --record)");
  }
}

process.exitCode = problems.length ? 1 : 0;
