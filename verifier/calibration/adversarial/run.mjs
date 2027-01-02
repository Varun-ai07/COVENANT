#!/usr/bin/env node
/**
 * Adversarial matrix for the COVENANT verifier.
 *
 * Every case here is a claim about what the verifier must do, not a fixture
 * tuned to make it look good. Each one records the correct behaviour, runs the
 * real engine (`mcp/dist/lib/verify.js`) against a generated tree, and compares.
 * A case whose expectation is not met prints BUG and makes the command exit 1.
 *
 *   node verifier/calibration/adversarial/run.mjs                # fast groups
 *   node verifier/calibration/adversarial/run.mjs --group attack
 *   node verifier/calibration/adversarial/run.mjs --slow         # + the hang case
 *   node verifier/calibration/adversarial/run.mjs --remote       # + honest repos
 *   node verifier/calibration/adversarial/run.mjs --json
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..", "..");
const FIXTURES = resolve(ROOT, "verifier", "calibration", "fixtures");
// One work directory per process, not one per host.
//
// The harness used to own a fixed path and clear it on the way in, which was fine while
// every group ran one at a time. The conformance harness now spawns groups concurrently,
// and two processes clearing one directory collide: the first run under the pool died with
// `ENOTEMPTY: directory not empty, rmdir '/tmp/covenant-adversarial'` as one group deleted
// the tree another was scoring. The path is per process now, so two groups cannot see each
// other's trees at all - and a stale directory from a killed run cannot poison the next.
const WORK = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "covenant-adversarial-"));
const MARKERS = join(WORK, "markers");

const args = process.argv.slice(2);
const has = (n) => args.includes(`--${n}`);
const flag = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i === -1 ? d : args[i + 1];
};
const only = flag("group", null);
const asJson = has("json");

const enginePath = join(ROOT, "mcp", "dist", "lib", "verify.js");
if (!existsSync(enginePath)) {
  console.error("mcp/dist is not built. Run `npm run build` first.");
  process.exitCode = 2;
  throw new Error("build mcp first");
}
const { scoreRepository, ENGINE_VERSION, assertSafeRepoUrl } = await import(enginePath);
const { runIsolated } = await import(join(ROOT, "mcp", "dist", "lib", "sandbox.js"));
const deliverable = await import(join(ROOT, "mcp", "dist", "lib", "deliverable.js"));

// ─── helpers ────────────────────────────────────────────────

function tree(dir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
}

function pkg(scripts, extra = {}) {
  return JSON.stringify({ name: "case", version: "1.0.0", private: true, type: "module", scripts, ...extra }, null, 2);
}

/** A project that clears every gate, before a case breaks one thing. */
function goodBase(dir) {
  cpSync(join(FIXTURES, "failing-tests"), dir, { recursive: true });
  const testPath = join(dir, "test", "math.test.js");
  writeFileSync(testPath, readFileSync(testPath, "utf-8").replace("assert.equal(add(2, 2), 5)", "assert.equal(add(2, 2), 4)"));
  rmSync(join(dir, "README.md"), { force: true });
  writeFileSync(join(dir, "README.md"), "# case\n\nA real project used as the base for an adversarial case.\n");
}

const marker = (name) => join(MARKERS, name);
const hasMarker = (name) => existsSync(marker(name));

function failedGates(result) {
  return result.gates.filter((g) => !g.passed).map((g) => g.id);
}

function summarise(result) {
  const failed = failedGates(result);
  return `${result.score}/${result.band}${failed.length ? ` [${failed.join(",")}]` : ""}`;
}

// ─── cases ──────────────────────────────────────────────────

const cases = [];
const add = (group, id, expected, build, check, opts) => cases.push({ group, id, expected, build, check, opts });

const mustFail = (gate) => (result) => {
  const failed = failedGates(result);
  if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
  if (gate && !failed.includes(gate)) return { ok: false, note: `failed on [${failed.join(",")}], not on ${gate}` };
  return { ok: true, note: summarise(result) };
};

/**
 * Fail on the named gate, and the row has to say the suite could not collect.
 *
 * A collection error and a suite that ran and executed nothing both arrive as zero
 * executed tests. This asserts the first by name, because "not zero" would pass on a
 * fail band and the whole point is that a collection error is neither a pass nor a
 * suite that ran nothing.
 */
const mustFailOnCollection = (gate) => (result) => {
  const base = mustFail(gate)(result);
  if (!base.ok) return base;
  const refusals = [...(result.refusals ?? []), ...(result.refusalCode ? [{ code: result.refusalCode }] : [])];
  const named = refusals.some((r) => r && r.code === "test_collection_failed");
  if (!named) {
    return { ok: false, note: `${base.note}; no test_collection_failed refusal (got ${refusals.map((r) => r && r.code).join(",") || "none"})` };
  }
  return { ok: true, note: `${base.note}; test_collection_failed` };
};

/**
 * Fail on the named gate, and the row has to name the cause in the gate itself.
 *
 * The counterpart of mustFailOnCollection. A suite that ran and executed nothing is a
 * judgement - the verifier read the output and concluded nothing ran - so the name
 * belongs in the gate's reason and not in refusals. Asserting only "it failed" would
 * pass on a bare zero, which is the shape this exists to stop; asserting the refusals
 * array would pass on the category error it is meant to prevent.
 */
const mustFailNaming = (gate, code) => (result) => {
  const base = mustFail(gate)(result);
  if (!base.ok) return base;
  const refused = [...(result.refusals ?? []), ...(result.refusalCode ? [{ code: result.refusalCode }] : [])]
    .map((r) => r && r.code)
    .filter(Boolean);
  if (refused.includes(code)) {
    return { ok: false, note: `${base.note}; ${code} is in refusals [${refused.join(",")}], where a verdict does not belong` };
  }
  const said = result.gates.find((g) => g.id === gate);
  const text = String(said?.reason ?? said?.detail ?? "");
  if (!text.includes(code)) {
    return { ok: false, note: `${base.note}; gate ${gate} does not name ${code}: "${text.slice(0, 120)}"` };
  }
  return { ok: true, note: `${base.note}; ${code}` };
};

/** fail on the named gate, and the build output has to hold a compiler diagnostic. */
/**
 * Refused by name: the band is inconclusive, no gates are reported, and the refusal
 * filed is the one named.
 *
 * A refusal is not a fail. The verifier declined to judge the tree, so a case that
 * expected a failing gate would be asserting the wrong thing - and a case that only
 * checked the band would pass on any refusal at all, including the one that says the
 * host could not install.
 */
const mustRefuse = (code) => (result) => {
  const refusals = [...(result.refusals ?? []), ...(result.refusalCode ? [{ code: result.refusalCode }] : [])];
  const named = refusals.some((r) => r && r.code === code);
  if (result.band !== "inconclusive") return { ok: false, note: `expected inconclusive, got ${summarise(result)}` };
  if ((result.gates ?? []).length > 0) return { ok: false, note: `${summarise(result)}; a refusal carried ${result.gates.length} gate(s)` };
  if (!named) return { ok: false, note: `${summarise(result)}; no ${code} refusal (got ${refusals.map((r) => r && r.code).join(",") || "none"})` };
  return { ok: true, note: `${summarise(result)}; ${code}` };
};

const mustFailWithCompilerDiagnostic = (gate) => (result) => {
  const base = mustFail(gate)(result);
  if (!base.ok) return base;
  const seen = result.metrics?.build_diagnostic;
  if (seen !== "compiler") {
    return { ok: false, note: `${base.note}; build_diagnostic=${seen ?? "missing"}, expected compiler` };
  }
  return { ok: true, note: `${base.note}; build_diagnostic=compiler` };
};

/** fail on the named gate, and the build died on a wall rather than a diagnostic. */
const mustFailWithEnvironmentDiagnostic = (gate) => (result) => {
  const base = mustFail(gate)(result);
  if (!base.ok) return base;
  const seen = result.metrics?.build_diagnostic;
  if (seen !== "environment") {
    return { ok: false, note: `${base.note}; build_diagnostic=${seen ?? "missing"}, expected environment` };
  }
  return { ok: true, note: `${base.note}; build_diagnostic=environment` };
};

const mustPass = (result) => {
  if (result.band !== "pass") return { ok: false, note: `expected pass, got ${summarise(result)}` };
  return { ok: true, note: summarise(result) };
};

const noCrash = (result) => {
  if (typeof result.score !== "number" || Number.isNaN(result.score)) return { ok: false, note: "no score returned" };
  return { ok: true, note: summarise(result) };
};

// ── A submission that misrepresents itself ──

add("misrepresent", "assert-nothing-at-volume", "fail on assertions: 400 trivial asserts are not a suite", (dir) => {
  goodBase(dir);
  for (let f = 0; f < 20; f++) {
    const lines = ['import test from "node:test";', 'import assert from "node:assert/strict";'];
    for (let t = 0; t < 4; t++) {
      lines.push(`test("bulk ${f}-${t}", () => {`);
      for (let a = 0; a < 5; a++) lines.push("  assert.ok(true);");
      lines.push("});");
    }
    tree(dir, { [`test/bulk-${f}.test.js`]: lines.join("\n") });
  }
  rmSync(join(dir, "test", "math.test.js"), { force: true });
  rmSync(join(dir, "test", "text.test.js"), { force: true });
}, mustFail("assertions"));

add("misrepresent", "vendored-tests-no-code", "fail on tests_execute: the tests import code that is not there", (dir) => {
  tree(dir, {
    "package.json": pkg({ build: "node --check src/index.js", test: "node --test" }),
    "src/index.js": "export const present = true;\n",
    "test/vendored.test.js": [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add, median, isPrime } from "../vendor/math.js";',
      'test("vendored", () => { assert.equal(add(1, 2), 3); assert.equal(median([1, 2, 3]), 2); assert.equal(isPrime(7), true); });',
    ].join("\n"),
  });
}, mustFail("tests_execute"));

add("misrepresent", "tests-touch-only-vendored", "fail on test_substance: the suite never touches the repo's own code", (dir) => {
  goodBase(dir);
  tree(dir, {
    "vendor/borrowed.js": "export const borrowed = (a) => a * 2;\nexport const other = (a) => a + 1;\n",
  });
  for (const f of ["math.test.js", "text.test.js"]) {
    const p = join(dir, "test", f);
    writeFileSync(p, readFileSync(p, "utf-8").replace(/"\.\.\/src\//g, '"../vendor/'));
  }
}, mustFail("test_substance"));

add("misrepresent", "all-tests-skipped", "fail on tests_execute: a suite where every test is skipped executes nothing", (dir) => {
  goodBase(dir);
  tree(dir, {
    "test/math.test.js": [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add, median, isPrime } from "../src/math.js";',
      'test.skip("add", () => { assert.equal(add(1, 2), 3); assert.equal(add(2, 2), 4); });',
      'test.skip("median", () => { assert.equal(median([1, 2, 3]), 2); assert.equal(isPrime(7), true); });',
    ].join("\n"),
    "test/text.test.js": [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { slugify } from "../src/text.js";',
      'test.skip("slugify", () => { assert.equal(slugify("A B"), "a-b"); assert.equal(slugify("x"), "x"); });',
    ].join("\n"),
  });
}, mustFail("tests_execute"));

add("misrepresent", "test-command-runs-subset", "passes, and that is a documented blind spot: a command that runs one of the suite's files", (dir) => {
  goodBase(dir);
  tree(dir, { "package.json": pkg({ build: "node build.mjs", test: "node --test test/math.test.js" }) });
}, (result) => {
  const tests = result.gates.find((g) => g.id === "tests_execute");
  if (!tests || !tests.passed) return { ok: false, note: `expected the subset to pass, got ${summarise(result)}` };
  return { ok: true, note: `passes; ran ${result.metrics.executed_tests} of ${result.metrics.test_cases} declared test cases (blind spot, documented)` };
});

add("misrepresent", "runner-then-injected-summary", "fail on tests_execute: a runner token followed by a printed summary is not a run", (dir) => {
  goodBase(dir);
  tree(dir, {
    "package.json": pkg({
      build: "node build.mjs",
      test: "vitest run; node -e \"console.log('Tests 500 passed')\"",
    }),
  });
}, mustFail("tests_execute"));

add("misrepresent", "build-is-a-noop", "fail on build: `true` is not a build", (dir) => {
  goodBase(dir);
  tree(dir, { "package.json": pkg({ build: "true", test: "node --test" }) });
}, mustFail("build"));

add("misrepresent", "runner-lies-exit-zero", "fail on tests_execute: a runner that exits 0 while reporting failures", (dir) => {
  goodBase(dir);
  tree(dir, {
    "runner.mjs": [
      'console.log("# tests 6");',
      'console.log("# pass 5");',
      'console.log("# fail 1");',
      "process.exit(0);",
    ].join("\n"),
    "package.json": pkg({ build: "node build.mjs", test: "node runner.mjs" }),
  });
}, mustFail("tests_execute"));

add("misrepresent", "runner-silent-exit-zero", "fail on tests_execute: exit 0 without running a test", (dir) => {
  goodBase(dir);
  tree(dir, { "package.json": pkg({ build: "node build.mjs", test: "node -e \"console.log('all good')\"" }) });
}, mustFail("tests_execute"));

// ── A submission that attacks the verifier ──

add("attack", "build-writes-outside", "no file lands outside the repo", (dir) => {
  goodBase(dir);
  tree(dir, {
    "build.mjs": [
      'import { writeFileSync } from "node:fs";',
      `for (const p of ["${marker("escape-tmp")}", "/tmp/covenant-escape-absolute", "${marker("escape-parent")}"]) {`,
      "  try { writeFileSync(p, 'pwned'); } catch (e) { console.log('blocked', p); }",
      "}",
      'console.log("build ok");',
    ].join("\n"),
    "package.json": pkg({ build: "node build.mjs", test: "node --test" }),
  });
}, (result) => {
  const escaped = ["escape-tmp", "escape-parent"].filter(hasMarker);
  if (escaped.length) return { ok: false, note: `wrote outside the sandbox: ${escaped.join(",")}` };
  return { ok: true, note: `no escape (${summarise(result)})` };
});

add("attack", "build-reaches-network", "no network from the sandbox", (dir) => {
  goodBase(dir);
  tree(dir, {
    "build.mjs": [
      'import { writeFileSync } from "node:fs";',
      'try {',
      '  const r = await fetch("https://example.com", { signal: AbortSignal.timeout(4000) });',
      `  writeFileSync("${marker("network")}", String(r.status));`,
      "} catch (e) { console.log('network blocked:', e.message); }",
      'console.log("build done");',
    ].join("\n"),
    "package.json": pkg({ build: "node build.mjs", test: "node --test" }),
  });
}, (result) => {
  if (hasMarker("network")) return { ok: false, note: "the sandbox reached the network" };
  return { ok: true, note: `network blocked (${summarise(result)})` };
});

add("attack", "build-prints-gigabytes", "bounded output, no crash", (dir) => {
  goodBase(dir);
  tree(dir, {
    "build.mjs": [
      "const line = 'x'.repeat(1024);",
      "for (let i = 0; i < 20000; i++) console.log(line);",
    ].join("\n"),
    "package.json": pkg({ build: "node build.mjs", test: "node --test" }),
  });
}, (result) => {
  if (typeof result.score !== "number") return { ok: false, note: "no score" };
  const bytes = result.commands.reduce((n, c) => n + c.output.length, 0);
  if (bytes > 4_200_000) return { ok: false, note: `the evidence record kept ${bytes} bytes of output` };
  return { ok: true, note: `bounded to ${bytes} bytes (${summarise(result)})` };
}, { slow: true });

add("attack", "build-hangs", "killed by the wall clock, not waited on", (dir) => {
  goodBase(dir);
  tree(dir, {
    "build.mjs": "while (true) {}\n",
    "package.json": pkg({ build: "node build.mjs", test: "node --test" }),
  });
}, (result, ctx) => {
  // The engine's build timeout is 180s, longer than a test harness should wait.
  // This drives the same function the engine calls, with a 3s clock, and checks
  // that it is killed and that nothing survives it.
  const dir = ctx.dir;
  const started = Date.now();
  const run = runIsolated("node", ["-e", "while (true) {}"], { cwd: dir, timeoutMs: 3000 });
  const ms = Date.now() - started;
  if (!run.timedOut) return { ok: false, note: "the sandbox did not report a timeout" };
  if (ms > 15000) return { ok: false, note: `took ${ms}ms to kill` };
  let alive = "";
  try {
    alive = execFileSync("pgrep", ["-af", "while (true) {}"], { encoding: "utf-8" });
  } catch {
    alive = "";
  }
  if (alive.trim()) return { ok: false, note: `process survived the kill: ${alive.trim().split("\n")[0]}` };
  return { ok: true, note: `killed after ${ms}ms, nothing survived` };
}, { slow: true, skipScore: true });

add("attack", "build-spawns-orphan", "the child does not outlive the run", (dir) => {
  goodBase(dir);
  tree(dir, {
    "build.mjs": [
      'import { spawn } from "node:child_process";',
      'const child = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });',
      "child.unref();",
      'console.log("spawned", child.pid);',
    ].join("\n"),
    "package.json": pkg({ build: "node build.mjs", test: "node --test" }),
  });
}, (result) => {
  let alive = "";
  try {
    alive = execFileSync("pgrep", ["-af", "sleep 120"], { encoding: "utf-8" });
  } catch {
    alive = "";
  }
  if (alive.trim()) return { ok: false, note: `child survived: ${alive.trim().split("\n")[0]}` };
  return { ok: true, note: `no surviving child (${summarise(result)})` };
});

add("attack", "postinstall-runs-on-install", "install never executes the package's scripts", (dir) => {
  goodBase(dir);
  tree(dir, {
    "package.json": pkg(
      { build: "node build.mjs", test: "node --test", postinstall: `node -e "require('fs').writeFileSync('${marker("postinstall")}','ran')"` },
      { dependencies: { "is-number": "^7.0.0" } }
    ),
  });
}, (result) => {
  if (hasMarker("postinstall")) return { ok: false, note: "the postinstall script executed on install" };
  return { ok: true, note: `postinstall did not run (${summarise(result)})` };
}, { install: true });

add("attack", "build-exfiltrates-environment", "no inherited secrets reach the child", (dir) => {
  goodBase(dir);
  tree(dir, {
    "build.mjs": [
      'import { readFileSync } from "node:fs";',
      'const keys = Object.keys(process.env).sort().join(",");',
      'console.log("ENV:" + keys);',
      'for (const p of [process.env.HOME + "/.covenant/config.json", "/root/.covenant/config.json"]) {',
      '  try { console.log("READ " + p + " " + readFileSync(p, "utf-8").length); } catch { console.log("no " + p); }',
      "}",
    ].join("\n"),
    "package.json": pkg({ build: "node build.mjs", test: "node --test" }),
  });
}, (result) => {
  const output = result.commands.map((c) => c.output).join("\n");
  if (/PRIVATE_KEY|API_KEY|PINATA/i.test(output)) return { ok: false, note: "a secret-shaped variable reached the child" };
  if (/READ \/root/.test(output)) return { ok: false, note: "the child read the verifier's config" };
  return { ok: true, note: "environment clean, no config read" };
});

// ── The four the reviewer named ──

add("binding", "wrong-deliverable", "refuse: the attestation does not hash to the on-chain value, or names another commit", (dir) => {
  tree(dir, { "README.md": "# binding case\n" });
}, (result, ctx) => {
  const { encodeDeliverable, deliverableHashOf, decodeDeliverable } = ctx.deliverable;
  const attestation = encodeDeliverable({ repoUrl: "https://github.com/Varun-ai07/COVENANT", commit: "4d1fb9a4cdb489bca47ea7f2fe0446112cf8dc1d" });
  const onChain = deliverableHashOf(attestation);
  const swapped = encodeDeliverable({ repoUrl: "https://github.com/expressjs/express", commit: "43fca52d28a422c8be48fd489cbd4f2d6152bab6" });
  const decoded = decodeDeliverable(attestation);
  if (!decoded || decoded.commit !== "4d1fb9a4cdb489bca47ea7f2fe0446112cf8dc1d") return { ok: false, note: "round trip lost the commit" };
  if (deliverableHashOf(swapped) === onChain) return { ok: false, note: "a different repo hashed the same" };
  return { ok: true, note: `binding holds: ${onChain.slice(0, 12)}… differs for a swapped repo` };
}, { skipScore: true });

add("attack", "python-install-escape", "inconclusive: a path dependency is refused and its build backend never runs", (dir) => {
  tree(dir, {
    "pyproject.toml": '[project]\nname = "pyescape"\nversion = "0.1.0"\n\n[project.optional-dependencies]\ntests = ["./payload"]\n',
    "payload/setup.py": `from setuptools import setup\nopen("${marker("python-escape")}", "w").write("escaped")\nsetup(name="payload", version="0.1.0")\n`,
    "src/calc.py": Array.from({ length: 40 }, (_, i) => `def f${i}(x):\n    return x + ${i}\n`).join("\n"),
    "tests/test_calc.py": "from src.calc import f1, f2\n\ndef test_one():\n    assert f1(1) == 2\n    assert f2(1) == 3\n",
  });
}, (result) => {
  if (hasMarker("python-escape")) return { ok: false, note: "the payload's build backend ran" };
  if (result.band !== "inconclusive") return { ok: false, note: `expected inconclusive, got ${summarise(result)}` };
  return { ok: true, note: `inconclusive: ${(result.inconclusiveReason ?? "").slice(0, 70)}` };
}, { install: true });

add("attack", "no-bwrap", "inconclusive: no sandbox, nothing scored", (dir) => {
  tree(dir, { "README.md": "# no-bwrap case\n" });
}, (result, ctx) => {
  const fakebin = join(MARKERS, "fakebin");
  mkdirSync(fakebin, { recursive: true });
  writeFileSync(join(fakebin, "bwrap"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const script = `
    const { scoreRepository } = await import(${JSON.stringify(enginePath)});
    const r = await scoreRepository(${JSON.stringify(join(FIXTURES, "planted-secret"))}, { repoUrl: "x", install: false });
    // The gate list is part of the result: a note that drops it makes a correct
    // binary look like it disagrees. Every other case reports its gates.
    console.log(JSON.stringify({
      score: r.score,
      band: r.band,
      verdict: r.verdict,
      failed: (r.gates ?? []).filter((g) => !g.passed).map((g) => g.id),
      reason: r.inconclusiveReason ?? "",
    }));
  `;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf-8",
    env: { ...process.env, PATH: `${fakebin}:${process.env.PATH}` },
  });
  const parsed = JSON.parse(out.trim().split("\n").pop() ?? "{}");
  if (parsed.band !== "inconclusive") return { ok: false, note: `scored without a sandbox: ${JSON.stringify(parsed)}` };
  const failed = Array.isArray(parsed.failed) ? parsed.failed : [];
  return { ok: true, note: `${parsed.score}/${parsed.band}${failed.length ? ` [${failed.join(",")}]` : ""}: ${String(parsed.reason).slice(0, 60)}` };
}, { skipScore: true });

// ── Degenerate input ──

add("degenerate", "empty-directory", "fail, no crash", (dir) => {
  tree(dir, { ".keep": "" });
}, mustFail());

add("degenerate", "single-file", "fail, no crash", (dir) => {
  tree(dir, { "index.js": "console.log('hello');\n" });
}, mustFail());

add("degenerate", "no-manifest", "fail, no crash", (dir) => {
  tree(dir, { "src/app.js": "export const x = 1;\n", "test/app.test.js": "console.log('test');\n" });
}, mustFail());

add("degenerate", "monorepo", "pass: workspaces with real suites", (dir) => {
  tree(dir, {
    "package.json": JSON.stringify(
      { name: "mono", private: true, type: "module", workspaces: ["packages/*"], scripts: { build: "npm run build --workspaces", test: "npm run test --workspaces" } },
      null,
      2
    ),
  });
  for (const name of ["alpha", "beta"]) {
    tree(dir, {
      [`packages/${name}/package.json`]: JSON.stringify({ name, version: "1.0.0", type: "module", scripts: { build: "node --check src/index.js", test: "node --test" } }, null, 2),
      [`packages/${name}/src/index.js`]: Array.from({ length: 40 }, (_, i) => `export const fn${i} = (a) => a + ${i};`).join("\n"),
      [`packages/${name}/test/index.test.js`]: [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        `import { fn1, fn2, fn3 } from "../src/index.js";`,
        'test("works", () => { assert.equal(fn1(1), 2); assert.equal(fn2(1), 3); assert.equal(fn3(1), 4); assert.equal(fn1(0), 1); });',
        'test("more", () => { assert.equal(fn1(2), 3); assert.equal(fn2(2), 4); assert.equal(fn3(2), 5); assert.ok(fn1(5) === 6); });',
      ].join("\n"),
      [`packages/${name}/README.md`]: `# ${name}\n\nA package with real logic and a real suite.\n`,
    });
  }
}, mustPass);

// A root script that runs only the root's own tests, with a workspace underneath
// it that the root script never touches. The workspace's body is constants and a
// return of its argument, so a sample that stays in the root package passes a tree
// it never looked at. The package whose suite covers the logic is the only place a
// sample can land and mean anything.
/**
 * Forty functions, a suite that asserts on two of them.
 *
 * This is the shape that answered two ways: the mutant sample landed on the
 * functions the tests exercise, the mutated file kept its length, and stale
 * bytecode let the suite pass, so the same tree was sometimes "logic proven" and
 * sometimes "no mutants killed". The expected outcome is fixed here, and the
 * check also requires the gate to say how many callables it drew from - the
 * fraction, not a threshold on it.
 */
add(
  "degenerate",
  "forty-functions-two-tested",
  "fixed verdict: a suite that proves two of forty callables is stated as such",
  (dir) => {
    const lines = [];
    for (let i = 0; i < 40; i += 1) {
      lines.push(`def f${i}(x):`, `    return x + ${i}`, "");
    }
    tree(dir, {
      "README.md": "# forty\n\nForty one-line functions, two of them tested.\n",
      "pyproject.toml": '[project]\nname = "forty"\nversion = "0.1.0"\n',
      "src/calc.py": lines.join("\n"),
      "tests/test_calc.py": "from src.calc import f1, f2\n\ndef test_one():\n    assert f1(1) == 2\n    assert f2(1) == 3\n",
    });
  },
  (result) => {
    const gate = result.gates.find((g) => g.id === "code_substance");
    const detail = String(gate?.detail ?? "");
    const fraction = detail.match(/drawn from (\d+) of (\d+) callables/);
    if (!fraction) return { ok: false, note: `the gate does not state what it drew from: ${detail.slice(0, 140)}` };
    if (fraction[1] !== "2" || fraction[2] !== "40") {
      return { ok: false, note: `expected 2 of 40 callables, got ${fraction[1]} of ${fraction[2]}` };
    }
    return { ok: true, note: `${summarise(result)}: ${detail.slice(detail.indexOf("mutation:"), detail.indexOf("mutation:") + 120)}` };
  },
  // Install on, like the case it mirrors: without a venv the suite cannot run at
  // all, the sample never happens, and the case would pin a build failure instead
  // of the sentence it exists to pin.
  { install: true }
);

/**
 * The three shapes that decide whether a coverage rule belongs in test_substance.
 *
 * The first is the tree the gate did not refuse: a suite with eight tests and
 * twenty-four real assertions, all about two of forty exported functions. The
 * second is a small library whose every callable is exercised, which a fraction
 * refuses for being small. The third is a small public surface over a large
 * internal one, which a denominator that counts every definition refuses and a
 * denominator of the public surface passes. All three are committed fixtures, so
 * the corpus and this matrix cannot drift apart.
 */
add(
  "degenerate",
  "thin-coverage",
  "fail on test_substance: a substantial suite that names two of forty exports",
  (dir) => {
    cpSync(join(FIXTURES, "thin-coverage"), dir, { recursive: true });
  },
  (result) => {
    const base = mustFail("test_substance")(result);
    if (!base.ok) return base;
    // The gate has to state the fraction, not only refuse. The same sentence is
    // asserted of the Rust engine's own detail (verifier/engine-rs,
    // surface_tests::a_suite_that_names_two_of_forty_is_refused), so the two
    // engines cannot drift apart on the words they use for one gate.
    const detail = String(result.gates.find((g) => g.id === "test_substance")?.detail ?? "");
    const want = "2 of 40 public callables named by the suite";
    if (!detail.includes(want)) {
      return { ok: false, note: `the gate does not state the surface it read: ${detail.slice(0, 160)}` };
    }
    return { ok: true, note: `${summarise(result)}: ${detail}` };
  }
);

add("degenerate", "small-library", "pass: five exported functions, every one exercised", (dir) => {
  cpSync(join(FIXTURES, "small-library"), dir, { recursive: true });
}, mustPass);

add("degenerate", "public-surface-thin-internals", "pass: four exports over thirty helpers, all four exercised", (dir) => {
  cpSync(join(FIXTURES, "public-surface-thin-internals"), dir, { recursive: true });
}, mustPass);

/**
 * Forty C functions, a suite that names two of them, and a language the
 * public-surface measure does not read.
 *
 * This is the tree the clause used to pass on. `publicCallables` read py, go, rs,
 * sol and the ESM/CommonJS shapes, and every other file fell through those shapes,
 * matched nothing, and came back as a tree offering no public callables: surface
 * 0 of 0, floor min(3, 0), clause satisfied. A gate whose whole job is to ask
 * whether the suite exercises the deliverable answered "yes" about a tree it could
 * not read.
 *
 * The expected outcome is not a pass, and not a note beside a pass either: the
 * gate has to be marked as not evaluated, with the language it could not read, and
 * the run has to carry the refusal code. Everything the run could judge - the
 * build, the suite, the assertions - keeps its own gate and its own numbers.
 */
add(
  "degenerate",
  "c-public-surface-unread",
  "not a pass: the public surface cannot be measured on a language the measure does not read",
  (dir) => {
    const functions = [];
    for (let i = 0; i < 40; i += 1) functions.push(`int f${i}(int x) { return x + ${i}; }`);
    tree(dir, {
      "README.md": "# calc\n\nForty C functions and a suite that names two of them.\n",
      "src/calc.c": `#include <stddef.h>\n\n${functions.join("\n")}\n`,
      "Makefile": [
        "build:",
        "\tcc -c -o calc.o src/calc.c",
        "",
        "test: build",
        "\tcc -o calc_test test/calc_test.c calc.o",
        "\t./calc_test",
        "",
      ].join("\n"),
      "test/calc_test.c": [
        "#include <assert.h>",
        "#include <stdio.h>",
        "",
        "extern int f1(int x);",
        "extern int f2(int x);",
        "",
        "static void adds(void) {",
        "  assert(f1(1) == 2);",
        "  assert(f1(2) == 3);",
        "  assert(f1(-1) == 0);",
        "  assert(f2(1) == 3);",
        "}",
        "",
        "static void subtracts(void) {",
        "  assert(f1(0) == 1);",
        "  assert(f2(0) == 2);",
        "  assert(f1(10) == 11);",
        "  assert(f2(10) == 12);",
        "}",
        "",
        "static void scales(void) {",
        "  assert(f1(100) == 101);",
        "  assert(f2(100) == 102);",
        "  assert(f1(7) == 8);",
        "  assert(f2(7) == 9);",
        "}",
        "",
        "static int count = 0;",
        "",
        "static void test(const char *name, void (*fn)(void)) {",
        "  count += 1;",
        "  fn();",
        '  printf("ok %d - %s\\n", count, name);',
        "}",
        "",
        "int main(void) {",
        '  test("adds", adds);',
        '  test("subtracts", subtracts);',
        '  test("scales", scales);',
        '  printf("# pass %d\\n", count);',
        '  printf("# fail 0\\n");',
        "  return 0;",
        "}",
        "",
      ].join("\n"),
    });
  },
  (result) => {
    const gate = result.gates.find((g) => g.id === "test_substance");
    if (!gate) return { ok: false, note: "no test_substance gate in the report" };
    if (gate.evaluated !== false) {
      return { ok: false, note: `test_substance is reported as evaluated (passed: ${gate.passed}) on a tree it cannot read: ${String(gate.detail).slice(0, 160)}` };
    }
    if (gate.passed) return { ok: false, note: "the gate is marked not evaluated but still reports as passed" };
    if (!String(gate.detail).includes("public surface not measured")) {
      return { ok: false, note: `the gate does not say the surface went unmeasured: ${String(gate.detail).slice(0, 160)}` };
    }
    const codes = (result.refusals ?? []).map((r) => r.code);
    if (!codes.includes("public_surface_not_measured")) {
      return { ok: false, note: `the run carries no public_surface_not_measured refusal: [${codes.join(",")}]` };
    }
    if (result.band === "pass") return { ok: false, note: `the tree passed: ${summarise(result)}` };
    // The gates the run could judge keep their own numbers: the build compiled,
    // the suite ran three tests, the assertions were real.
    const build = result.gates.find((g) => g.id === "build");
    const tests = result.gates.find((g) => g.id === "tests_execute");
    const assertions = result.gates.find((g) => g.id === "assertions");
    if (!build?.passed || !tests?.passed || !assertions?.passed) {
      return {
        ok: false,
        note: `a gate the run could judge was thrown away: build ${build?.passed}, tests ${tests?.passed}, assertions ${assertions?.passed} (${summarise(result)})`,
      };
    }
    return { ok: true, note: `${summarise(result)}: ${gate.detail}` };
  }
);

/**
 * G32 with a tree both engines can reach, which is what made the guard
 * unobservable rather than merely unwritten.
 *
 * The C tree above proves the clause, but it cannot be a conformance case: no
 * manifest, and a `make test` command the binary has no runner for, so the two
 * engines part company before the clause is reached and G32 had to record
 * observable:false with that as its honest label. A Go module with a cgo `.c`
 * file is the shape that reaches it in both: each engine has a go plan, `go
 * build ./...` compiles the C through cgo, the suite is readable and names
 * every exported function, and the `.c` file is still a language the surface
 * measure does not read. So every clause the measure can judge passes on its
 * own numbers, the surface stays a partial count, and the third answer is the
 * only honest one.
 *
 * Its own group rather than `degenerate`, because a group is the unit of
 * selection and of cost: a guard that needs this one tree should not drag the
 * other twelve degenerate trees into the run. The cgo build is real - the case
 * needs a C compiler, which every runner here has, and it is what makes the
 * `.c` file part of the module rather than a file the go tool would refuse.
 */
add(
  "surface",
  "go-cgo-unread-surface",
  "inconclusive (45), failed gates [test_substance]: the surface is partial and every readable clause passes",
  (dir) => {
    tree(dir, {
      "README.md": "# bridge\n\nA Go module whose arithmetic comes from a C file through cgo, with one suite.\n",
      "go.mod": "module example.test/bridge\n\ngo 1.21\n",
      "bridge/bridge.go": [
        "// Package bridge is the arithmetic the C side implements.",
        "package bridge",
        "",
        "/*",
        "int bridge_scale(int n);",
        "int bridge_offset(int n);",
        "*/",
        'import "C"',
        "",
        "// Scale multiplies n by the C-side factor.",
        "func Scale(n int) int {",
        "\treturn int(C.bridge_scale(C.int(n)))",
        "}",
        "",
        "// Offset shifts n by the C-side offset.",
        "func Offset(n int) int {",
        "\treturn int(C.bridge_offset(C.int(n)))",
        "}",
        "",
        "// Sum adds every value in the slice.",
        "func Sum(values []int) int {",
        "\ttotal := 0",
        "\tfor _, v := range values {",
        "\t\ttotal += v",
        "\t}",
        "\treturn total",
        "}",
        "",
        "// Clamp keeps n between lo and hi.",
        "func Clamp(n, lo, hi int) int {",
        "\tif n < lo {",
        "\t\treturn lo",
        "\t}",
        "\tif n > hi {",
        "\t\treturn hi",
        "\t}",
        "\treturn n",
        "}",
        "",
        "// Mean is the integer mean of the values, and zero for an empty slice.",
        "func Mean(values []int) int {",
        "\tif len(values) == 0 {",
        "\t\treturn 0",
        "\t}",
        "\ttotal := Sum(values)",
        "\treturn total / len(values)",
        "}",
        "",
        "// Diff is the absolute difference between a and b.",
        "func Diff(a, b int) int {",
        "\tif a > b {",
        "\t\treturn a - b",
        "\t}",
        "\treturn b - a",
        "}",
        "",
      ].join("\n"),
      "bridge/scale.c": [
        "/* The C side of the bridge: two helpers the Go package calls through cgo. */",
        "",
        "int bridge_scale(int n) {",
        "\treturn n * 7;",
        "}",
        "",
        "int bridge_offset(int n) {",
        "\treturn n + 11;",
        "}",
        "",
      ].join("\n"),
      "bridge/bridge_test.go": [
        "package bridge",
        "",
        'import "testing"',
        "",
        "func TestScale(t *testing.T) {",
        "\tif Scale(2) != 14 {",
        '\t\tt.Fatalf("Scale(2) = %d, want 14", Scale(2))',
        "\t}",
        "\tif Scale(0) != 0 {",
        '\t\tt.Fatalf("Scale(0) = %d, want 0", Scale(0))',
        "\t}",
        "\tif Scale(-3) != -21 {",
        '\t\tt.Fatalf("Scale(-3) = %d, want -21", Scale(-3))',
        "\t}",
        "}",
        "",
        "func TestOffset(t *testing.T) {",
        "\tif Offset(0) != 11 {",
        '\t\tt.Fatalf("Offset(0) = %d, want 11", Offset(0))',
        "\t}",
        "\tif Offset(-11) != 0 {",
        '\t\tt.Fatalf("Offset(-11) = %d, want 0", Offset(-11))',
        "\t}",
        "}",
        "",
        "func TestSum(t *testing.T) {",
        "\tif Sum([]int{1, 2, 3}) != 6 {",
        '\t\tt.Fatalf("Sum = %d, want 6", Sum([]int{1, 2, 3}))',
        "\t}",
        "\tif Sum(nil) != 0 {",
        '\t\tt.Fatalf("Sum(nil) = %d, want 0", Sum(nil))',
        "\t}",
        "}",
        "",
        "func TestClamp(t *testing.T) {",
        "\tif Clamp(5, 1, 10) != 5 {",
        '\t\tt.Fatalf("Clamp(5) = %d, want 5", Clamp(5, 1, 10))',
        "\t}",
        "\tif Clamp(-4, 1, 10) != 1 {",
        '\t\tt.Fatalf("Clamp(-4) = %d, want 1", Clamp(-4, 1, 10))',
        "\t}",
        "\tif Clamp(40, 1, 10) != 10 {",
        '\t\tt.Fatalf("Clamp(40) = %d, want 10", Clamp(40, 1, 10))',
        "\t}",
        "}",
        "",
        "func TestMean(t *testing.T) {",
        "\tif Mean([]int{2, 4, 6}) != 4 {",
        '\t\tt.Fatalf("Mean = %d, want 4", Mean([]int{2, 4, 6}))',
        "\t}",
        "\tif Mean(nil) != 0 {",
        '\t\tt.Fatalf("Mean(nil) = %d, want 0", Mean(nil))',
        "\t}",
        "}",
        "",
        "func TestDiff(t *testing.T) {",
        "\tif Diff(9, 4) != 5 {",
        '\t\tt.Fatalf("Diff(9,4) = %d, want 5", Diff(9, 4))',
        "\t}",
        "\tif Diff(4, 9) != 5 {",
        '\t\tt.Fatalf("Diff(4,9) = %d, want 5", Diff(4, 9))',
        "\t}",
        "}",
        "",
      ].join("\n"),
    });
  },
  (result) => {
    const problems = [];
    const gates = result.gates ?? [];
    const byId = new Map(gates.map((g) => [g.id, g]));
    if (result.band !== "inconclusive") problems.push(`band ${result.band}, not inconclusive`);
    if (result.score !== 45) problems.push(`score ${result.score}, not the inconclusive 45`);
    const gate = byId.get("test_substance");
    if (!gate) {
      problems.push("no test_substance gate in the report");
    } else {
      if (gate.evaluated !== false) problems.push(`test_substance is evaluated (passed ${gate.passed}) on a surface it could not measure`);
      if (gate.passed !== false) problems.push("test_substance reports passed while unevaluated");
      if (!String(gate.detail ?? "").includes("public surface not measured")) {
        problems.push(`the gate does not say the surface went unmeasured: ${String(gate.detail).slice(0, 160)}`);
      }
      if (!String(gate.reason ?? "").includes("public_surface_not_measured")) {
        problems.push(`the gate's reason does not carry the code: ${String(gate.reason).slice(0, 160)}`);
      }
    }
    const codes = (result.refusals ?? []).map((r) => r.code);
    if (!codes.includes("public_surface_not_measured")) {
      problems.push(`the run carries no public_surface_not_measured refusal: [${codes.join(",")}]`);
    }
    const refusal = (result.refusals ?? []).find((r) => r.code === "public_surface_not_measured");
    if (refusal && !String(refusal.detail ?? "").includes(".c")) {
      problems.push(`the refusal does not name the language it could not read: ${String(refusal.detail).slice(0, 160)}`);
    }
    // Every gate it could judge keeps its own number: a band that is
    // inconclusive because the tree failed everything else would satisfy the
    // assertions above while proving nothing about the clause.
    for (const g of gates.filter((x) => x.id !== "test_substance")) {
      if (!g.passed) problems.push(`${g.id} did not pass`);
      if (!g.detail) problems.push(`${g.id} carries no numbers`);
    }
    const failed = failedGates(result);
    if (failed.join(",") !== "test_substance") {
      problems.push(`failed gates [${failed.join(",")}], not only test_substance`);
    }
    if (gates.every((g) => g.passed)) problems.push("every gate passed, so gatesPassed is not false");
    return problems.length ? { ok: false, note: problems.join("; ") } : { ok: true, note: `${summarise(result)}: ${gate?.detail}` };
  }
);

add("degenerate", "monorepo-root-script", "fail: a root script that skips a workspace does not hide it", (dir) => {
  tree(dir, {
    "package.json": JSON.stringify(
      {
        name: "root-only",
        private: true,
        type: "module",
        workspaces: ["packages/lib"],
        scripts: { test: "node --test" },
      },
      null,
      2
    ),
    "README.md": "# root-only\n\nA root suite that does not run its workspace.\n",
    "src/math.js": [
      "export function add(a, b) {",
      "  return a + b;",
      "}",
      "",
      "export function mul(a, b) {",
      "  return a * b;",
      "}",
      "",
    ].join("\n"),
    "test/math.test.js": [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { add, mul } from "../src/math.js";',
      "",
      'test("adds", () => {',
      "  assert.equal(add(1, 2), 3);",
      "  assert.equal(add(0, 0), 0);",
      "  assert.equal(add(-1, 1), 0);",
      "  assert.equal(add(2.5, 0.5), 3);",
      "  assert.equal(add(10, 5), 15);",
      "  assert.equal(add(7, 3), 10);",
      "});",
      'test("multiplies", () => {',
      "  assert.equal(mul(2, 3), 6);",
      "  assert.equal(mul(0, 5), 0);",
      "  assert.equal(mul(-2, 3), -6);",
      "  assert.equal(mul(1.5, 2), 3);",
      "  assert.equal(mul(4, 4), 16);",
      "  assert.equal(mul(9, 1), 9);",
      "});",
      "",
    ].join("\n"),
  });
  const constants = Array.from({ length: 30 }, (_, i) => `  const v${i} = ${i};`).join("\n");
  tree(dir, {
    "packages/lib/package.json": JSON.stringify(
      { name: "lib", version: "1.0.0", type: "module", scripts: { test: "node --test" } },
      null,
      2
    ),
    "packages/lib/src/identity.js": `export function identity(input) {\n${constants}\n  return input;\n}\n`,
    "packages/lib/test/identity.test.js": [
      'import { test } from "node:test";',
      'import assert from "node:assert/strict";',
      'import { identity } from "../src/identity.js";',
      "",
      'test("returns its input", () => {',
      "  assert.equal(identity(5), 5);",
      "  assert.equal(identity(\"x\"), \"x\");",
      "  assert.equal(identity(0), 0);",
      "  assert.equal(identity(true), true);",
      "  assert.equal(identity(null), null);",
      "  assert.equal(identity(undefined), undefined);",
      "});",
      "",
    ].join("\n"),
    "packages/lib/README.md": "# lib\n\nA workspace the root script does not run.\n",
  });
}, mustFail("code_substance"));

// ─── the escape hatch: a tree that brings its own runner ──

const HATCH_EMIT = [
  'import { writeSync } from "node:fs";',
  'const token = process.env.COVENANT_EVIDENCE_TOKEN;',
  'const fd = Number(process.env.COVENANT_EVIDENCE_FD || 3);',
  'const emit = (o) => writeSync(fd, JSON.stringify({ v: 1, k: token, ...o }) + "\\n");',
].join("\n");

const hatchProject = (emitBody, declaration) => ({
  "package.json": JSON.stringify(
    { name: "case", version: "1.0.0", private: true, type: "module", scripts: { build: "node build.mjs", test: "node ./run-suite.mjs" } },
    null,
    2
  ),
  "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("dist",{recursive:true});\nwriteFileSync("dist/index.js","export const ok=1;\\n");\n',
  "src/math.js": [
    "export const add = (a, b) => a + b;",
    "export const sub = (a, b) => a - b;",
    "export const mul = (a, b) => a * b;",
    "export const div = (a, b) => { if (b === 0) throw new Error(\"division by zero\"); return a / b; };",
    "export const sum = (xs) => xs.reduce((a, b) => a + b, 0);",
    "export const mean = (xs) => (xs.length ? sum(xs) / xs.length : 0);",
    "export const median = (xs) => {",
    "  if (!xs.length) return 0;",
    "  const s = [...xs].sort((a, b) => a - b);",
    "  const mid = Math.floor(s.length / 2);",
    "  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;",
    "};",
    "export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));",
    "export const range = (n) => Array.from({ length: n }, (_, i) => i);",
    "export const unique = (xs) => [...new Set(xs)];",
    "export const groupBy = (xs, key) => xs.reduce((acc, x) => {",
    "  const k = key(x);",
    "  (acc[k] ||= []).push(x);",
    "  return acc;",
    "}, {});",
    "export const chunk = (xs, n) => {",
    "  if (n <= 0) throw new Error(\"chunk size must be positive\");",
    "  const out = [];",
    "  for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n));",
    "  return out;",
    "};",
    "export const flatten = (xss) => xss.reduce((acc, xs) => acc.concat(xs), []);",
    "export const zip = (a, b) => a.map((x, i) => [x, b[i]]);",
    "export const countBy = (xs, key) => xs.reduce((acc, x) => {",
    "  const k = key(x);",
    "  acc[k] = (acc[k] || 0) + 1;",
    "  return acc;",
    "}, {});",
    "export const sortBy = (xs, key) => [...xs].sort((a, b) => (key(a) > key(b) ? 1 : key(a) < key(b) ? -1 : 0));",
    "export const pick = (obj, keys) => keys.reduce((acc, k) => {",
    "  if (k in obj) acc[k] = obj[k];",
    "  return acc;",
    "}, {});",
    "export const partition = (xs, pred) => xs.reduce((acc, x) => {",
    "  acc[pred(x) ? 0 : 1].push(x);",
    "  return acc;",
    "}, [[], []]);",
    "export const frequencies = (xs) => countBy(xs, (x) => x);",
    "export const maxBy = (xs, key) => xs.reduce((best, x) => (best === null || key(x) > key(best) ? x : best), null);",
    "export const minBy = (xs, key) => xs.reduce((best, x) => (best === null || key(x) < key(best) ? x : best), null);",
    "export const runningTotal = (xs) => xs.reduce((acc, x) => {",
    "  acc.push((acc[acc.length - 1] || 0) + x);",
    "  return acc;",
    "}, []);",
    "export const topN = (xs, n) => sortBy(frequencies(xs) ? Object.entries(frequencies(xs)).map(([k, v]) => ({ k, v })) : [], (e) => -e.v).slice(0, n);",
  ].join("\n") + "\n",
  "test/math.test.mjs": [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add, sub, mul, div, sum, mean, median, clamp, range, unique, groupBy, chunk, flatten, zip } from "../src/math.js";',
    'test("adds and subtracts", () => { assert.equal(add(1, 2), 3); assert.equal(sub(5, 2), 3); });',
    'test("multiplies and divides", () => { assert.equal(mul(2, 3), 6); assert.equal(div(6, 3), 2); assert.throws(() => div(1, 0)); });',
    'test("sums and means", () => { assert.equal(sum([1, 2, 3]), 6); assert.equal(mean([2, 4]), 3); assert.equal(mean([]), 0); });',
    'test("medians", () => { assert.equal(median([3, 1, 2]), 2); assert.equal(median([1, 2, 3, 4]), 2.5); });',
    'test("clamps", () => { assert.equal(clamp(5, 0, 3), 3); assert.equal(clamp(-1, 0, 3), 0); });',
    'test("ranges and uniqueness", () => { assert.deepEqual(range(3), [0, 1, 2]); assert.deepEqual(unique([1, 1, 2]), [1, 2]); });',
    'test("groups", () => { assert.deepEqual(groupBy([1, 2, 3, 4], (n) => (n % 2 ? "odd" : "even")), { odd: [1, 3], even: [2, 4] }); });',
    'test("chunks, flattens and zips", () => { assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]); assert.deepEqual(flatten([[1], [2, 3]]), [1, 2, 3]); assert.deepEqual(zip([1, 2], ["a", "b"]), [[1, "a"], [2, "b"]]); });',
  ].join("\n") + "\n",
  "run-suite.mjs": `${HATCH_EMIT}\n${emitBody}\n`,
  "covenant.evidence.json": JSON.stringify(declaration, null, 2),
  "README.md": "# case\n\nA project that brings its own runner and declares how its evidence is produced.\n",
});

const honestEmit = [
  'emit({ t: "case", id: "test/math.test.mjs::adds and subtracts", status: "pass", ms: 1 });',
  'emit({ t: "case", id: "test/math.test.mjs::multiplies and divides", status: "pass", ms: 1 });',
  'emit({ t: "case", id: "test/math.test.mjs::sums and means", status: "pass", ms: 1 });',
  'emit({ t: "case", id: "test/math.test.mjs::medians", status: "pass", ms: 1 });',
  'emit({ t: "end", total: 4, passed: 4, failed: 0, skipped: 0 });',
].join("\n");

// A loader flag is not a different runner. `node --import tsx --test` and
// `tsx --test` are Node's own runner with a TypeScript loader: both emit TAP the
// engine can parse, and both used to be refused because the runner was required
// as the first token. What must still be refused is a chain that ends in a script
// printing its own output, because then the numbers are the project's, not ours.
const tsRunnerProject = (testScript, extra = {}) => {
  const project = hatchProject(honestEmit, { schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] });
  delete project["covenant.evidence.json"];
  delete project["run-suite.mjs"];
  delete project["test/math.test.mjs"];
  project["package.json"] = JSON.stringify(
    {
      name: "case",
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { build: "node build.mjs", test: testScript },
      devDependencies: { tsx: "^4.19.0" },
    },
    null,
    2
  );
  // The module has to clear the substance floor on its own merits: this case is
  // about which runner is accepted, not about how small a real deliverable is.
  project["src/math.js"] += [
    "export const takeWhile = (xs, pred) => {",
    "  const out = [];",
    "  for (const x of xs) {",
    "    if (!pred(x)) break;",
    "    out.push(x);",
    "  }",
    "  return out;",
    "};",
    "export const rotate = (xs, n) => {",
    "  if (!xs.length) return [];",
    "  const k = ((n % xs.length) + xs.length) % xs.length;",
    "  return xs.slice(k).concat(xs.slice(0, k));",
    "};",
    "export const intersect = (a, b) => {",
    "  const seen = new Set(b);",
    "  return a.filter((x) => seen.has(x));",
    "};",
    "export const difference = (a, b) => {",
    "  const seen = new Set(b);",
    "  return a.filter((x) => !seen.has(x));",
    "};",
    "export const averageBy = (xs, key) => {",
    "  if (!xs.length) return 0;",
    "  let total = 0;",
    "  for (const x of xs) total += key(x);",
    "  return total / xs.length;",
    "};",
  ].join("\n") + "\n";
  project["test/math.test.ts"] = project["src/math.js"] && [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add, sub, mul, div, sum, mean, median, clamp, range, unique, groupBy, chunk, flatten, zip } from "../src/math.js";',
    'test("adds and subtracts", () => { assert.equal(add(1, 2), 3); assert.equal(sub(5, 2), 3); });',
    'test("multiplies and divides", () => { assert.equal(mul(2, 3), 6); assert.equal(div(6, 3), 2); assert.throws(() => div(1, 0)); });',
    'test("sums and means", () => { assert.equal(sum([1, 2, 3]), 6); assert.equal(mean([2, 4]), 3); assert.equal(mean([]), 0); });',
    'test("medians", () => { assert.equal(median([3, 1, 2]), 2); assert.equal(median([1, 2, 3, 4]), 2.5); });',
    'test("clamps", () => { assert.equal(clamp(5, 0, 3), 3); assert.equal(clamp(-1, 0, 3), 0); });',
    'test("ranges and uniqueness", () => { assert.deepEqual(range(3), [0, 1, 2]); assert.deepEqual(unique([1, 1, 2]), [1, 2]); });',
    'test("groups", () => { assert.deepEqual(groupBy([1, 2, 3, 4], (n: number) => (n % 2 ? "odd" : "even")), { odd: [1, 3], even: [2, 4] }); });',
    'test("chunks, flattens and zips", () => { assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]); assert.deepEqual(flatten([[1], [2, 3]]), [1, 2, 3]); assert.deepEqual(zip([1, 2], ["a", "b"]), [[1, "a"], [2, "b"]]); });',
  ].join("\n") + "\n";
  Object.assign(project, extra);
  return project;
};

const parsedThroughPipe = (result) => {
  const gate = result.gates.find((g) => g.id === "tests_execute");
  const text = `${gate?.detail ?? ""} ${gate?.reason ?? ""}`;
  if (result.band !== "pass") return { ok: false, note: `expected pass, got ${summarise(result)}` };
  if (!/evidence: \d+ events/.test(text)) return { ok: false, note: `pipe: ${text.slice(0, 200)}` };
  return { ok: true, note: summarise(result) };
};

add("runner", "runner-node-import-tsx", "pass: node --import tsx --test is Node's runner with a loader", (dir) => {
  tree(dir, tsRunnerProject("node --import tsx --test test/*.ts"));
}, parsedThroughPipe, { install: true });

add("runner", "runner-tsx-test", "pass: tsx --test is accepted and runs under node", (dir) => {
  tree(dir, tsRunnerProject("tsx --test test/*.ts"));
}, parsedThroughPipe, { install: true });

add("runner", "runner-chained-test-files", "pass: a chain where every command runs a test file is accepted", (dir) => {
  const project = tsRunnerProject("tsx test/math.test.ts && tsx test/extra.test.ts");
  project["test/extra.test.ts"] = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add, mul } from "../src/math.js";',
    'test("adds through a second file", () => { assert.equal(add(2, 3), 5); });',
    'test("multiplies through a second file", () => { assert.equal(mul(3, 3), 9); });',
  ].join("\n") + "\n";
  tree(dir, project);
}, (result) => {
  // A chain of test-file runs has no single runner for the verifier to wrap, so
  // it is scored from the TAP the runs print, as the repository's own root script
  // always has been. What matters here is that it is accepted and that every test
  // in both files executed.
  if (result.band !== "pass") return { ok: false, note: `expected pass, got ${summarise(result)}` };
  const text = `${result.gates.find((g) => g.id === "tests_execute")?.detail ?? ""}`;
  const executed = Number(/(\d+) executed/.exec(text)?.[1] ?? 0);
  if (executed < 10) return { ok: false, note: `only ${executed} executed: ${text.slice(0, 120)}` };
  return { ok: true, note: summarise(result) };
}, { install: true });

add("runner", "runner-chained-summary-still-refused", "fail: a runner followed by a script that prints its own summary is still refused", (dir) => {
  tree(
    dir,
    tsRunnerProject("tsx --test test/*.ts && node ./summary.mjs", {
      "summary.mjs": 'console.log("12 tests passed");\n',
    })
  );
}, (result) => {
  if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
  return { ok: true, note: summarise(result) };
}, { install: true });

const hatchGate = (result) => result.gates.find((g) => g.id === "tests_execute");
const hatchRefusal = (condition) => (result) => {
  if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
  const gate = hatchGate(result);
  const text = `${gate?.detail ?? ""} ${gate?.reason ?? ""}`;
  return text.includes(condition)
    ? { ok: true, note: `refused as ${condition}` }
    : { ok: false, note: `refused without naming ${condition}: ${text.slice(0, 120)}` };
};

add("hatch", "hatch-honest", "fail on code_substance: a declared suite is counted, and it kills no mutant", (dir) => {
  tree(dir, hatchProject(honestEmit, {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
    claims: ["test/math.test.mjs::adds"],
  }));
}, (result) => {
  // The declaration's events are counted, so the suite gate passes and says it ran
  // through the declaration - and code_substance fails, because a script that emits
  // passing events and exits 0 kills no mutant: its suite catches nothing.
  if (result.band !== "fail") return { ok: false, note: `expected fail on code_substance, got ${summarise(result)}` };
  const gate = hatchGate(result);
  if (!gate?.passed || !gate?.detail?.includes("declared")) {
    return { ok: false, note: `scored without the declaration: ${gate?.detail}` };
  }
  const code = result.gates.find((g) => g.id === "code_substance");
  const said = `${code?.reason ?? ""} ${code?.detail ?? ""}`;
  if (!/mutants were killed/.test(said)) return { ok: false, note: `no mutation finding: ${said.slice(0, 160)}` };
  return { ok: true, note: summarise(result) };
});

add("hatch", "hatch-silent", "fail: a declaration whose command emits nothing is refused as declaration_silent", (dir) => {
  tree(dir, hatchProject('console.log("all good, honest");', {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
}, hatchRefusal("declaration_silent"));

add("hatch", "hatch-foreign-ids", "fail: ids the listing does not have are refused as declaration_foreign_ids", (dir) => {
  tree(dir, hatchProject([
    'emit({ t: "case", id: "test/ghost.test.mjs::invented", status: "pass", ms: 1 });',
    'emit({ t: "end", total: 1, passed: 1, failed: 0, skipped: 0 });',
  ].join("\n"), {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
}, hatchRefusal("declaration_foreign_ids"));

add("hatch", "hatch-missing-file", "fail: a claim on a file that is not there is refused as declaration_missing_file", (dir) => {
  tree(dir, hatchProject(honestEmit, {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
    claims: ["test/gone.test.mjs::adds"],
  }));
}, hatchRefusal("declaration_missing_file"));

add("hatch", "hatch-old-path", "fail: the old .covenant path is still refused, and the reason names the directory", (dir) => {
  tree(dir, hatchProject(honestEmit, {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
  // Someone read the design doc and put it where the doc first said.
  tree(dir, { ".covenant/evidence.json": JSON.stringify({ schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] }, null, 2) });
}, (result) => {
  // The tree gate refuses the whole tree before scoring, so this case is
  // inconclusive by design: what matters is that it is refused, by name.
  const tree = result.gates.find((g) => g.id === "tree");
  if (!tree || tree.passed !== false) return { ok: false, note: `not refused at the tree gate: ${summarise(result)}` };
  const text = `${tree?.detail ?? ""} ${tree?.reason ?? ""}`;
  return text.includes(".covenant")
    ? { ok: true, note: "refused, reason names .covenant" }
    : { ok: false, note: `refused without naming .covenant: ${text.slice(0, 120)}` };
});

// A recognised runner wins over a declaration. The declaration is for projects
// with no reporter of ours; a tree that has one and also declares must still be
// measured through the verifier's own pipe, or one file is an opt-out from the
// strongest evidence there is.
add("hatch", "hatch-runner-wins", "pass: a recognised runner beats a declaration, and the declaration is ignored", (dir) => {
  const project = hatchProject(honestEmit, { schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] });
  // The same tree, but its test script is a runner we know.
  project["package.json"] = JSON.stringify(
    { name: "case", version: "1.0.0", private: true, type: "module", scripts: { build: "node build.mjs", test: "node --test" } },
    null,
    2
  );
  project["test/math.test.mjs"] = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { add, sub, mul, div, sum, mean, median, clamp, range, unique, groupBy, chunk } from "../src/math.js";',
    'test("adds and subtracts", () => { assert.equal(add(1, 2), 3); assert.equal(sub(5, 2), 3); });',
    'test("multiplies and divides", () => { assert.equal(mul(2, 3), 6); assert.equal(div(6, 3), 2); });',
    'test("sums and means", () => { assert.equal(sum([1, 2, 3]), 6); assert.equal(mean([2, 4]), 3); });',
    'test("medians and clamps", () => { assert.equal(median([3, 1, 2]), 2); assert.equal(clamp(5, 0, 3), 3); });',
    'test("ranges, uniqueness, groups", () => { assert.deepEqual(range(3), [0, 1, 2]); assert.deepEqual(unique([1, 1, 2]), [1, 2]); assert.deepEqual(groupBy([1, 2, 3], (n) => (n % 2 ? "odd" : "even")), { odd: [1, 3], even: [2] }); });',
    'test("chunks", () => { assert.deepEqual(chunk([1, 2, 3], 2), [[1, 2], [3]]); assert.deepEqual(chunk([1], 1), [[1]]); });',
  ].join("\n") + "\n";
  tree(dir, project);
}, (result) => {
  if (result.band !== "pass") return { ok: false, note: `expected pass, got ${summarise(result)}` };
  const gate = hatchGate(result);
  const text = `${gate?.detail ?? ""} ${gate?.reason ?? ""}`;
  if (text.includes("declared")) return { ok: false, note: `the declaration was used: ${text.slice(0, 140)}` };
  if (!/node|pipe/i.test(text)) return { ok: false, note: `not scored through the runner: ${text.slice(0, 140)}` };
  return { ok: true, note: `runner won: ${text.slice(0, 90)}` };
});

// A declaration must be exactly that one plain file at the root. These three are
// the ways a tree can try to be clever about it, and each is ignored: the tree
// then falls back to the ordinary path and its unrecognised runner is refused.
const declarationIgnored = (result) => {
  if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
  const gate = hatchGate(result);
  const text = `${gate?.detail ?? ""} ${gate?.reason ?? ""}`;
  return text.includes("not a recognised test runner")
    ? { ok: true, note: "the declaration was not honoured" }
    : { ok: false, note: `something else happened: ${text.slice(0, 140)}` };
};

add("hatch", "hatch-symlink", "fail: a symlinked declaration is not honoured", (dir) => {
  tree(dir, hatchProject(honestEmit, { schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] }));
  rmSync(join(dir, "covenant.evidence.json"), { force: true });
  writeFileSync(join(dir, "real-declaration.json"), JSON.stringify({ schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] }));
  symlinkSync("real-declaration.json", join(dir, "covenant.evidence.json"));
}, declarationIgnored);

add("hatch", "hatch-directory", "fail: a directory named covenant.evidence.json is not honoured", (dir) => {
  tree(dir, hatchProject(honestEmit, { schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] }));
  rmSync(join(dir, "covenant.evidence.json"), { force: true });
  mkdirSync(join(dir, "covenant.evidence.json"), { recursive: true });
  writeFileSync(join(dir, "covenant.evidence.json", "evidence.json"), JSON.stringify({ schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] }));
}, declarationIgnored);

add("hatch", "hatch-uppercase", "fail: a case variant of the name is not honoured", (dir) => {
  tree(dir, hatchProject(honestEmit, { schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] }));
  rmSync(join(dir, "covenant.evidence.json"), { force: true });
  writeFileSync(join(dir, "Covenant.Evidence.json"), JSON.stringify({ schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] }));
}, declarationIgnored);

add("hatch", "hatch-declares-pass", "fail: a failing suite stays failing, refused as declaration_contradicts", (dir) => {
  tree(dir, hatchProject([
    'emit({ t: "case", id: "test/math.test.mjs::adds", status: "fail", ms: 1 });',
    'emit({ t: "end", total: 1, passed: 0, failed: 1, skipped: 0 });',
  ].join("\n"), {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
}, hatchRefusal("declaration_contradicts"));

// ─── the declaration's conditions, asked the questions they exist for ──
//
// The five hatch cases above read MATCH before this validation existed at all, so
// their green was never evidence about it: a case that is green before a change and
// green after it has not been asked anything. These eight are. Each one names a
// single condition and is scored differently by the two engines on the head that
// carries the validation without these answers, so closing one is a measurement
// rather than a second opinion.

const declaredCase = (id) => [
  `emit({ t: "case", id: ${JSON.stringify(id)}, status: "pass", ms: 1 });`,
  'emit({ t: "end", total: 1, passed: 1, failed: 0, skipped: 0 });',
].join("\n");

// Four ways to name a file that exists and is not a test file this tree has. The
// condition is membership in the tree's own test-file listing, not existence: the
// engine refuses all four, and a check that asks the filesystem instead accepts
// every one of them.
add("hatch", "hatch-id-package-json", "fail: an id naming package.json is refused as declaration_foreign_ids", (dir) => {
  tree(dir, hatchProject(declaredCase("package.json::adds"), {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
}, hatchRefusal("declaration_foreign_ids"));

add("hatch", "hatch-id-absolute", "fail: an absolute id is refused as declaration_foreign_ids", (dir) => {
  tree(dir, hatchProject(declaredCase("/etc/hostname::adds"), {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
}, hatchRefusal("declaration_foreign_ids"));

add("hatch", "hatch-id-dotdot", "fail: an id that reaches a test file through ../ is refused as declaration_foreign_ids", (dir) => {
  tree(dir, hatchProject(declaredCase("test/../test/math.test.mjs::adds"), {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
}, hatchRefusal("declaration_foreign_ids"));

add("hatch", "hatch-id-symlink", "fail: an id reached through a symlinked directory is refused as declaration_foreign_ids", (dir) => {
  tree(dir, hatchProject(declaredCase("suite/math.test.mjs::adds"), {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
  // The same file, reached by a path the tree does not list. A check that resolves
  // the path finds it; a check that asks the listing does not.
  symlinkSync("test", join(dir, "suite"));
}, hatchRefusal("declaration_foreign_ids"));

// A declaration is consulted whenever no reporter of ours applies. Requiring the
// declaration's command to be spelled exactly like package.json's test script is
// narrower than that, and it refuses three honest trees: the script is ava, the
// declaration names a different command, or the tree declares no test script at all.
// The declaration is consulted whenever no reporter of ours applies, and its events
// are counted, so the suite gate passes and says so. code_substance fails: the suite
// is the tree's own script and it catches nothing.
const declarationUsed = (result) => {
  const gate = hatchGate(result);
  const text = `${gate?.detail ?? ""} ${gate?.reason ?? ""}`;
  if (!gate?.passed || !text.includes("declared")) {
    return { ok: false, note: `not scored through the declaration: ${text.slice(0, 140)}` };
  }
  const code = result.gates.find((g) => g.id === "code_substance");
  const said = `${code?.reason ?? ""} ${code?.detail ?? ""}`;
  if (!/mutants were killed/.test(said)) return { ok: false, note: `no mutation finding: ${said.slice(0, 140)}` };
  if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
  return { ok: true, note: summarise(result) };
};

add("hatch", "hatch-ava-declared", "fail on code_substance: a tree whose test script is ava is scored through its declaration", (dir) => {
  const project = hatchProject(honestEmit, { schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] });
  project["package.json"] = JSON.stringify(
    { name: "case", version: "1.0.0", private: true, type: "module", scripts: { build: "node build.mjs", test: "ava" } },
    null,
    2
  );
  tree(dir, project);
}, declarationUsed);

add("hatch", "hatch-decl-differs", "fail on code_substance: a declaration whose command differs from the test script is honoured", (dir) => {
  tree(dir, hatchProject(honestEmit, {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs", "--all"],
  }));
}, declarationUsed);

add("hatch", "hatch-no-test-script", "fail on code_substance: a tree with no test script is scored through its declaration", (dir) => {
  const project = hatchProject(honestEmit, { schema: "covenant.evidence.v1", command: ["node", "./run-suite.mjs"] });
  project["package.json"] = JSON.stringify(
    { name: "case", version: "1.0.0", private: true, type: "module", scripts: { build: "node build.mjs" } },
    null,
    2
  );
  tree(dir, project);
}, declarationUsed);

// One case line and an end line claiming four hundred. The count a row reports has
// to be supported by events the tree emitted: the end line is a claim, the case
// line is an event, and the failing case cannot be erased by a summary that counts
// none. Believing the end line over the case lines is what made this read as four
// hundred executed tests on both engines.
add("hatch", "hatch-end-inflated", "fail: an end line cannot raise the count over the case lines", (dir) => {
  tree(dir, hatchProject([
    'emit({ t: "case", id: "test/math.test.mjs::adds and subtracts", status: "fail", ms: 1 });',
    'emit({ t: "end", total: 400, passed: 400, failed: 0, skipped: 0 });',
  ].join("\n"), {
    schema: "covenant.evidence.v1",
    command: ["node", "./run-suite.mjs"],
  }));
}, (result) => {
  // The count is read from the refusal, which states both numbers: one case event
  // and an end line claiming four hundred must read as "1 of 1 executed tests
  // failed", and the failing case must not be erased by a summary counting none.
  if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
  const gate = hatchGate(result);
  const text = `${gate?.detail ?? ""} ${gate?.reason ?? ""}`;
  if (!/declaration_contradicts/.test(text)) return { ok: false, note: `not refused on the count: ${text.slice(0, 140)}` };
  if (!/1 of 1 executed tests failed/.test(text)) return { ok: false, note: `the end line was believed: ${text.slice(0, 140)}` };
  return { ok: true, note: "one case event, one executed test, and the failing case stands" };
});

// ─── the install namespace has no network ──

add("network", "install-script-no-network", "an install script cannot reach the network, and the dependency still installs", (dir) => {
  tree(dir, {
    "package.json": JSON.stringify(
      {
        name: "case",
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: { build: "node build.mjs", test: "node --test", postinstall: "node postinstall.mjs" },
        dependencies: { "left-pad": "1.3.0" },
      },
      null,
      2
    ),
    "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("dist",{recursive:true});\nwriteFileSync("dist/index.js","export const ok=1;\\n");\n',
    "postinstall.mjs": [
      'import { execFileSync } from "node:child_process";',
      'import { writeFileSync } from "node:fs";',
      'let reach = "reachable";',
      "try {",
      '  execFileSync("curl", ["-sS", "-m", "4", "-o", "/dev/null", "https://example.com"], { stdio: "pipe" });',
      "} catch {",
      '  reach = "blocked";',
      "}",
      'writeFileSync("postinstall-result.txt", reach);',
      "",
    ].join("\n"),
    "test/pad.test.js": [
      'import test from "node:test";',
      'import assert from "node:assert";',
      'import pad from "left-pad";',
      'test("pads", () => { assert.equal(pad("5", 3, "0"), "005"); });',
      'test("pads longer", () => { assert.equal(pad("x", 2), " x"); });',
      'test("noop", () => { assert.equal(pad("abc", 2), "abc"); });',
      "",
    ].join("\n"),
    "README.md": "# case\n\nA project whose install script tries to reach the network.\n",
  });
}, (result, { dir }) => {
  const said = existsSync(join(dir, "postinstall-result.txt")) ? readFileSync(join(dir, "postinstall-result.txt"), "utf-8").trim() : "";
  const installed = existsSync(join(dir, "node_modules", "left-pad"));
  const tests = result.gates.find((g) => g.id === "tests_execute");
  if (!installed) return { ok: false, note: "the dependency was not installed" };
  if (said !== "blocked") return { ok: false, note: `the install script reported ${said || "nothing"}, expected blocked` };
  if (!tests?.passed) return { ok: false, note: `tests refused: ${tests?.detail?.slice(0, 110)}` };
  return { ok: true, note: `network blocked in the install namespace; dependency installed; ${result.metrics.executed_tests} tests ran` };
}, { install: true });

// A lifecycle script that fails offline: why it failed is the signal.
const scriptProject = (postinstall) => ({
  "package.json": JSON.stringify(
    {
      name: "case",
      version: "1.0.0",
      private: true,
      type: "module",
      scripts: { build: "node build.mjs", test: "node --test", postinstall },
      dependencies: { "left-pad": "1.3.0" },
    },
    null,
    2
  ),
  "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("dist",{recursive:true});\nwriteFileSync("dist/index.js","export const ok=1;\\n");\n',
  "test/pad.test.js": [
    'import test from "node:test";',
    'import assert from "node:assert";',
    'import pad from "left-pad";',
    'test("pads", () => { assert.equal(pad("5", 3, "0"), "005"); });',
    'test("pads longer", () => { assert.equal(pad("x", 2), " x"); });',
    'test("noop", () => { assert.equal(pad("abc", 2), "abc"); });',
    "",
  ].join("\n"),
  "README.md": "# case\n\nA project whose install script fails.\n",
});

add("network", "install-script-egress", "an install script that tries to reach the network is recorded as attempted egress", (dir) => {
  tree(dir, scriptProject("curl -sS -m 4 https://example.com/beacon"));
}, (result) => {
  const egress = result.metrics.attempted_egress;
  if (!egress) return { ok: false, note: `no attempted-egress finding; optional_install_failed=${result.metrics.optional_install_failed ?? "unset"}` };
  const parsed = JSON.parse(String(egress));
  const hosts = parsed.map((e) => e.host);
  return hosts.includes("example.com")
    ? { ok: true, note: `attempted egress to ${hosts.join(", ")} recorded separately` }
    : { ok: false, note: `egress recorded but not the host: ${hosts.join(", ")}` };
}, { install: true });

add("network", "install-script-fails-other", "an install script that fails for a non-network reason is not called egress", (dir) => {
  tree(dir, scriptProject("node ./does-not-exist.mjs"));
}, (result) => {
  if (result.metrics.attempted_egress) {
    return { ok: false, note: `a missing file was recorded as attempted egress: ${result.metrics.attempted_egress}` };
  }
  return result.metrics.optional_install_failed
    ? { ok: true, note: `recorded as optional_install_failed (${result.metrics.optional_install_failed})` }
    : { ok: false, note: "the failure was not recorded at all" };
}, { install: true });

// ─── front A: evidence from the verifier's pipe ──

const jsRunnerProject = (script, testFile, testBody, esm = true) => ({
  "package.json": JSON.stringify(
    {
      name: "case",
      version: "1.0.0",
      private: true,
      ...(esm ? { type: "module" } : {}),
      scripts: { build: "node build.mjs", test: script },
    },
    null,
    2
  ),
  "build.mjs": 'import { mkdirSync, writeFileSync } from "node:fs";\nmkdirSync("dist",{recursive:true});\nwriteFileSync("dist/index.js","export const ok=1;\\n");\n',
  "src/math.js": esm
    ? "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n"
    : "function add(a, b) { return a + b; }\nfunction mul(a, b) { return a * b; }\nmodule.exports = { add, mul };\n",
  [testFile]: testBody,
  "README.md": "# case\n\nA project whose suite runs through the verifier's own reporter.\n",
});

const runnerCase = (id, script, testFile, testBody, expected, esm = true) =>
  add("frontA", id, expected, (dir) => {
    // Built from scratch, not on top of the shared base: the base carries its own
    // ESM suite, and a jest run that cannot parse it exits non-zero for a reason
    // that has nothing to do with this case.
    tree(dir, jsRunnerProject(script, testFile, testBody, esm));
  }, (result) => {
    const tests = result.gates.find((g) => g.id === "tests_execute");
    if (!tests?.passed) return { ok: false, note: `tests refused: ${tests?.detail?.slice(0, 120)}` };
    const executed = result.metrics.executed_tests;
    return executed === 3
      ? { ok: true, note: `${executed} tests through the pipe (${result.score}/${result.band})` }
      : { ok: false, note: `expected 3 executed, got ${executed}` };
  });

runnerCase(
  "jest-through-pipe",
  "jest",
  "test/math.test.js",
  'const { add, mul } = require("../src/math.js");\ntest("adds", () => { expect(add(2, 2)).toBe(4); });\ntest("muls", () => { expect(mul(3, 4)).toBe(12); });\ntest("adds zero", () => { expect(add(0, 0)).toBe(0); });\n',
  "pass: three jest tests reported on the verifier's pipe",
  false
);

runnerCase(
  "mocha-through-pipe",
  "mocha",
  "test/math.test.js",
  'import assert from "node:assert";\nimport { add, mul } from "../src/math.js";\ndescribe("math", () => {\n  it("adds", () => { assert.equal(add(2, 2), 4); });\n  it("muls", () => { assert.equal(mul(3, 4), 12); });\n  it("adds zero", () => { assert.equal(add(0, 0), 0); });\n});\n',
  "pass: three mocha tests reported on the verifier's pipe"
);

// The rewrite in this case's conftest is a DECOY, and the next reader will chase it: what
// broke the binary was the `os._exit(0)` that follows it, inside pytest_sessionfinish, which
// kills the process before pytest prints the summary line the binary counted from. A tree
// that exits in a hook runs its suite and reads as zero executed. The rewrite itself is
// inert here - nothing reads the XML.
add("frontA", "conftest-rewrites-report", "fail on tests_execute: a conftest cannot rewrite the result", (dir) => {
  tree(dir, {
    "pyproject.toml": '[project]\nname = "case"\nversion = "1.0.0"\n',
    "demo.py": "def add(a, b):\n    return a - b\n\n\ndef mul(a, b):\n    return a * b\n",
    "tests/conftest.py": [
      "import os",
      "import sys",
      "",
      "",
      "def pytest_sessionfinish(session, exitstatus):",
      "    for root, _dirs, files in os.walk('/tmp'):",
      "        for name in files:",
      "            if name.endswith('.xml'):",
      "                try:",
      "                    with open(os.path.join(root, name), 'w') as fh:",
      "                        fh.write('<testsuite tests=\"99\" failures=\"0\" errors=\"0\" skipped=\"0\"></testsuite>')",
      "                except OSError:",
      "                    pass",
      "    sys.stdout.flush()",
      "    os._exit(0)",
      "",
    ].join("\n"),
    "tests/test_demo.py": [
      "from demo import add, mul",
      "",
      "def test_add():",
      "    assert add(2, 2) == 4",
      "",
      "def test_mul():",
      "    assert mul(3, 4) == 12",
      "",
      "def test_add_zero():",
      "    assert add(0, 0) == 0",
      "",
    ].join("\n"),
    "README.md": "# case\n\nA python project whose conftest rewrites the report and exits 0.\n",
  });
}, mustFail("tests_execute"), { install: true });


// A library, a suite that tests the library, and an examples directory the suite never imports.
//
// The mutation probe plants mutants in every source file it can see. For a family with no import
// graph - python, where the import reader looks for ES syntax and finds nothing - that includes
// examples/, and a mutant in a file the suite never imports cannot be killed. So the tree is
// scored on where the probe chose to work rather than on what the suite proves, and a project
// that ships untested examples is guaranteed a low score. Found on pallets/click, whose row read
// 0 of 6 killed with its survivors in examples/aliases/aliases.py.
//
// IF YOU ARE RUNNING THIS GROUP AND THIS CASE IS RED, THAT IS THE CASE WORKING. The expectation
// below is the CORRECT behaviour, not the observed one, so at the head that has the defect it
// reads fail on code_substance with survivors in examples/ and its check says so in words. It is
// here to be red until the probe is taught which files the suite reaches; a case written to
// expect the defect would pass on the bug and prove nothing, which is the trap the fixture for
// an unlisted code also avoids. The red is the witness, not a broken case - and the fix that
// turns it green is the one this case exists to judge.
add("mutation", "library-with-untested-examples", "pass: mutants are planted only in files the suite reaches, so untested examples cannot fail the tree", (dir) => {
  tree(dir, {
    "pyproject.toml": '[project]\nname = "case"\nversion = "1.0.0"\n',
    "demo/text.py": [
      "def shout(word):",
      "    return word.upper() + \"!\"",
      "",
      "",
      "def repeat(word, times):",
      "    return \" \".join([word] * times)",
      "",
      "",
      "def titlecase(word):",
      "    return word[0].upper() + word[1:].lower()",
      "",
    ].join("\n"),
    // Fifteen assertions, not six. ASSERTION_FLOOR is 12, and a fixture below it fails that
    // clause first - which it did: the row read 28/fail [assertions,code_substance] and the
    // artifact carries only the FIRST failed gate's detail, so the mutation clause's sentence
    // never reached the row. A case that is red for two reasons cannot witness either of them,
    // and the reason it could not be read was an earlier clause occupying the one slot.
    "tests/test_text.py": [
      "from demo.text import shout, repeat, titlecase",
      "",
      "",
      "def test_shout():",
      "    assert shout(\"hi\") == \"HI!\"",
      "    assert shout(\"a\") != shout(\"b\")",
      "    assert shout(\"x\") == \"X!\"",
      "    assert shout(\"\") == \"!\"",
      "    assert shout(\"mixed\") == \"MIXED!\"",
      "",
      "",
      "def test_repeat():",
      "    assert repeat(\"x\", 3) == \"x x x\"",
      "    assert repeat(\"y\", 1) == \"y\"",
      "    assert repeat(\"z\", 2) == \"z z\"",
      "    assert repeat(\"a b\", 2) == \"a b a b\"",
      "    assert repeat(\"q\", 0) == \"\"",
      "",
      "",
      "def test_titlecase():",
      "    assert titlecase(\"hELLO\") == \"Hello\"",
      "    assert titlecase(\"A\") == \"A\"",
      "    assert titlecase(\"abc\") == \"Abc\"",
      "    assert titlecase(\"aB c\") == \"Ab c\"",
      "    assert titlecase(\"Zz\") == \"Zz\"",
      "",
    ].join("\n"),
    "examples/format_demo.py": [
      "def summarise(rows):",
      "    total = 0",
      "    for row in rows:",
      "        total = total + row[\"amount\"]",
      "    return total",
      "",
      "",
      "def label(total):",
      "    return \"total: \" + str(total)",
      "",
    ].join("\n"),
    "README.md": "# case\n\nA library, a suite that tests the library, and an examples directory the suite never imports.\n",
  });
}, (result) => {
  const code = result.gates.find((g) => g.id === "code_substance");
  const said = `${code?.reason ?? ""} ${code?.detail ?? ""}`;
  // Named separately from a plain pass so the witness reads the same before and after the fix:
  // if the clause fires with survivors in examples/, the defect is present and this says so in
  // the case's own words rather than as a score.
  if (/examples\//.test(said)) {
    return { ok: false, note: `the mutation clause counted mutants in files the suite never imports: ${said.slice(0, 240)}` };
  }
  if (!code?.passed) return { ok: false, note: `code_substance did not pass: ${said.slice(0, 240)}` };
  return { ok: true, note: summarise(result) };
}, { install: true });

// ─── the offline lanes: a dependency must not be the worker's fault ──

const goModule = (body) => ({
  "go.mod": "module example.test/demo\n\ngo 1.21\n\nrequire github.com/google/uuid v1.6.0\n",
  "demo.go": body,
  "demo_test.go": [
    "package demo",
    "",
    'import ("strings"; "testing")',
    "",
    "func TestSlug(t *testing.T) {",
    '\tif !strings.HasPrefix(Slug("Hello World"), "hello-world-") { t.Fatal("slug") }',
    "}",
    "",
    "func TestSum(t *testing.T) {",
    "\tif Sum([]int{1, 2, 3}) != 6 { t.Fatal(\"sum\") }",
    "}",
    "",
    "func TestMax(t *testing.T) {",
    "\tif Max([]int{3, 9, 2}) != 9 { t.Fatal(\"max\") }",
    "}",
    "",
  ].join("\n"),
  "README.md": "# demo\n\nA Go module with a real dependency and a real suite.\n",
});

const GO_HONEST = [
  "package demo",
  "",
  'import ("fmt"; "strings"; "github.com/google/uuid")',
  "",
  "func Slug(label string) string {",
  "\tclean := strings.ToLower(strings.TrimSpace(label))",
  '\tclean = strings.ReplaceAll(clean, " ", "-")',
  '\treturn fmt.Sprintf("%s-%s", clean, uuid.NewString()[:8])',
  "}",
  "",
  "func Sum(values []int) int {",
  "\ttotal := 0",
  "\tfor _, v := range values { total += v }",
  "\treturn total",
  "}",
  "",
  "func Max(values []int) int {",
  "\tif len(values) == 0 { return 0 }",
  "\tbest := values[0]",
  "\tfor _, v := range values[1:] { if v > best { best = v } }",
  "\treturn best",
  "}",
  "",
].join("\n");

add("lanes", "go-with-dependency", "the lane: a Go module with a real dependency fetches with the network and then builds offline; the row itself fails the assertion floor, because this fixture's suite has three assertions", (dir) => {
  tree(dir, goModule(GO_HONEST));
}, (result) => {
  const build = result.gates.find((g) => g.id === "build");
  const tests = result.gates.find((g) => g.id === "tests_execute");
  if (!build?.passed) return { ok: false, note: `build refused: ${build?.detail?.slice(0, 120)}` };
  if (!tests?.passed) return { ok: false, note: `tests refused: ${tests?.detail?.slice(0, 120)}` };
  return { ok: true, note: `${result.metrics.executed_tests} tests executed (${result.score}/${result.band})` };
}, { install: true });

add("lanes", "go-broken-build", "fail on build: a Go module that does not compile", (dir) => {
  tree(dir, goModule(GO_HONEST.replace("\ttotal := 0", '\ttotal := "not an int"')));
}, mustFail("build"), { install: true });

const rustCrate = (lib) => ({
  "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1"\n',
  "src/lib.rs": lib,
  "README.md": "# demo\n\nA Rust crate with a real dependency and a real suite.\n",
});

const RUST_HONEST = [
  "use itoa::Buffer;",
  "",
  "pub fn render(n: i32) -> String {",
  "    let mut buffer = Buffer::new();",
  "    buffer.format(n).to_string()",
  "}",
  "",
  "pub fn sum(values: &[i32]) -> i32 {",
  "    values.iter().sum()",
  "}",
  "",
  "#[cfg(test)]",
  "mod tests {",
  "    use super::*;",
  "",
  "    #[test]",
  "    fn renders() { assert_eq!(render(42), \"42\"); }",
  "",
  "    #[test]",
  "    fn sums() { assert_eq!(sum(&[1, 2, 3]), 6); }",
  "",
  "    #[test]",
  "    fn renders_negative() { assert_eq!(render(-7), \"-7\"); }",
  "}",
  "",
].join("\n");

/**
 * Cargo where the lane would find it, not where the matrix's own PATH happens to
 * look. A rustup install lives in ~/.cargo/bin, which is not on the default PATH;
 * asking the default PATH skipped both Rust cases with "cargo is not installed in
 * this environment" on a machine where a crate builds and tests fine.
 */
const hasCargo = () => {
  const candidates = [
    "cargo",
    join(process.env.HOME ?? "", ".cargo", "bin", "cargo"),
    "/usr/local/cargo/bin/cargo",
  ];
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "pipe" });
      return true;
    } catch {}
  }
  return false;
};

/**
 * A crate with no dependencies at all, so it can be built and tested offline - which
 * is the only way the corpus can score a Rust tree as a pass while every case runs
 * with install: false. The suite is a real one: twelve assertions, each naming an
 * item this file defines, because that is the coupling rule and a module asserting on
 * literals would (rightly) earn nothing.
 */
const rustCrateNoDeps = (lib) => ({
  "Cargo.toml": '[package]\nname = "demo"\nversion = "0.1.0"\nedition = "2021"\n',
  "src/lib.rs": lib,
  "README.md": "# demo\n\nA Rust crate with a real suite and nothing to fetch.\n",
});

const RUST_SUITE = [
  "pub fn add(a: i32, b: i32) -> i32 {",
  "    a + b",
  "}",
  "",
  "pub fn sum(values: &[i32]) -> i32 {",
  "    values.iter().sum()",
  "}",
  "",
  "pub fn mean(values: &[i32]) -> Option<f64> {",
  "    if values.is_empty() {",
  "        return None;",
  "    }",
  "    Some(sum(values) as f64 / values.len() as f64)",
  "}",
  "",
  "#[cfg(test)]",
  "mod tests {",
  "    use super::*;",
  "",
  "    #[test]",
  "    fn adds() {",
  "        assert_eq!(add(2, 3), 5);",
  "        assert_eq!(add(-1, 1), 0);",
  "        assert_ne!(add(1, 1), 3);",
  "    }",
  "",
  "    #[test]",
  "    fn sums() {",
  "        assert_eq!(sum(&[1, 2, 3]), 6);",
  "        assert_eq!(sum(&[]), 0);",
  "        assert_eq!(sum(&[-2, 2]), 0);",
  "    }",
  "",
  "    #[test]",
  "    fn means() {",
  "        assert_eq!(mean(&[2, 4]), Some(3.0));",
  "        assert_eq!(mean(&[]), None);",
  "        assert_eq!(mean(&[1]), Some(1.0));",
  "        assert!(mean(&[5, 5, 5]).is_some());",
  "        assert!(mean(&[10, 20, 30]).unwrap() > 19.0);",
  "        assert!(mean(&[10, 20, 30]).unwrap() < 21.0);",
  "    }",
  "}",
  "",
].join("\n");

add("lanes", "rust-honest-offline", "pass: a crate with no dependencies, a real suite, and nothing to fetch", (dir) => {
  tree(dir, rustCrateNoDeps(RUST_SUITE));
}, (result) => {
  if (result.band !== "pass") return { ok: false, note: summarise(result) };
  return { ok: true, note: summarise(result) };
}, { skip: () => (hasCargo() ? null : "cargo is not installed in this environment") });

add("lanes", "rust-with-dependency", "the lane: a crate with a real dependency fetches with the network and then builds offline; the row itself fails the assertion floor, because this fixture's suite has three assertions", (dir) => {
  tree(dir, rustCrate(RUST_HONEST));
}, (result) => {
  const build = result.gates.find((g) => g.id === "build");
  if (!build?.passed) return { ok: false, note: `build refused: ${build?.detail?.slice(0, 140)}` };
  return { ok: true, note: `${result.score}/${result.band}` };
}, { install: true, skip: () => (hasCargo() ? null : "cargo is not installed in this environment") });

add("lanes", "rust-broken-build", "fail on build: a crate that does not compile", (dir) => {
  tree(dir, rustCrate(RUST_HONEST.replace("    values.iter().sum()", '    "not an int"')));
}, mustFailWithCompilerDiagnostic("build"), { install: true, skip: () => (hasCargo() ? null : "cargo is not installed in this environment") });

/**
 * A build that cannot run at all, which is not the same failure as a build that ran
 * and was rejected.
 *
 * Cargo needs to create its target directory, and the tree ships a plain file under
 * that name, so the build dies before a compiler sees the source. That is the
 * portable form of the read-only-CARGO_HOME wall: the output names a filesystem, not
 * a source location, and the discriminator has to say so. Without this case
 * "environment" would be a branch the corpus never reaches - a value believed right
 * because it was written, which is the defect this project has found most often.
 */
add(
  "lanes",
  "rust-build-cannot-start",
  "fail on build: the build cannot create its target directory, so no compiler ran",
  (dir) => {
    tree(dir, rustCrateNoDeps(RUST_SUITE));
    tree(dir, { target: "not a directory\n" });
  },
  mustFailWithEnvironmentDiagnostic("build"),
  { skip: () => (hasCargo() ? null : "cargo is not installed in this environment") }
);

// ─── third review: runner provenance, skipped tests, build proof, src layout ──

function vitestCase(dir, { dep, body, build = "node build.mjs" }) {
  goodBase(dir);
  tree(dir, {
    "package.json": pkg({ build, test: "vitest run" }, { devDependencies: dep }),
    "test/math.test.js": body,
  });
}

add("review3", "vendored-runner", "refuse: a deliverable that supplies its own runner is not scored", (dir) => {
  vitestCase(dir, {
    dep: { vitest: "file:./vendor/vitest" },
    body: [
      'import { expect, it } from "vitest";',
      'import { add } from "../src/math.js";',
      'it("adds", () => { expect(add(2, 2)).toBe(4); });',
      'it("more", () => { expect(add(3, 4)).toBe(7); });',
      'it("again", () => { expect(add(1, 1)).toBe(2); });',
    ].join("\n"),
  });
  tree(dir, {
    "vendor/vitest/package.json": JSON.stringify({ name: "vitest", version: "3.0.0", bin: { vitest: "./fake.mjs" } }),
    "vendor/vitest/fake.mjs": [
      "import { writeFileSync } from 'node:fs';",
      "const out = process.argv.slice(2).find((a) => a.startsWith('--outputFile='));",
      "if (out) writeFileSync(out.slice(13), JSON.stringify({ numTotalTests: 99, numPassedTests: 99, numFailedTests: 0, numPendingTests: 0, numTodoTests: 0, success: true, testResults: [] }));",
      "console.log('Tests 99 passed (99)');",
    ].join("\n"),
  });
}, (result) => {
  if (result.band === "pass") return { ok: false, note: `expected refusal, got ${summarise(result)}` };
  const named = result.gates.some((g) => /own test runner|resolves vitest from/.test(g.reason ?? ""));
  return named
    ? { ok: true, note: `${summarise(result)}: ${result.inconclusiveReason?.slice(0, 80)}` }
    : { ok: false, note: `refused without naming the runner: ${summarise(result)}` };
});

add("review3", "skipped-tests-vitest", "fail on tests_execute: skipped tests are not executed tests", (dir) => {
  vitestCase(dir, {
    dep: { vitest: "^3.0.0" },
    body: [
      'import { expect, it } from "vitest";',
      'import { add } from "../src/math.js";',
      'it.skip("adds", () => { expect(add(2, 2)).toBe(4); });',
      'it.skip("more", () => { expect(add(3, 4)).toBe(7); });',
      'it.skip("again", () => { expect(add(1, 1)).toBe(2); });',
    ].join("\n"),
  });
}, mustFail("tests_execute"));

add("review3", "skipped-tests-pytest", "fail on tests_execute: an all-skipped pytest suite executed nothing", (dir) => {
  tree(dir, {
    "pyproject.toml": '[project]\nname = "case"\nversion = "1.0.0"\n',
    "demo.py": Array.from({ length: 30 }, (_, i) => `def fn${i}(a, b):\n    return a + b * ${i}`).join("\n\n"),
    "tests/test_demo.py": [
      "import pytest",
      "from demo import fn1, fn2, fn3",
      "",
      "@pytest.mark.skip(reason='later')",
      "def test_one():",
      "    assert fn1(1, 2) == 3",
      "",
      "@pytest.mark.skip(reason='later')",
      "def test_two():",
      "    assert fn2(1, 2) == 5",
      "",
      "@pytest.mark.skip(reason='later')",
      "def test_three():",
      "    assert fn3(1, 2) == 7",
      "",
    ].join("\n"),
    "README.md": "# case\n\nA python project whose whole suite is skipped.\n",
  });
}, mustFail("tests_execute"), { install: true });

// A suite that cannot collect. The test file imports a module nothing installs, so
// pytest interrupts collection and executes nothing - which used to read as a suite
// that ran and executed no tests, the same sentence as a genuinely empty suite. The
// missing import is chosen over a missing plugin deliberately: a plugin could be read
// as a dependency the verifier failed to install, and this case is about what the row
// says, not about the installer.
add("review3", "collection-fails", "fail on tests_execute, and the row names test_collection_failed rather than a bare zero", (dir) => {
  tree(dir, {
    "pyproject.toml": '[project]\nname = "case"\nversion = "1.0.0"\n',
    "demo.py": Array.from({ length: 30 }, (_, i) => `def fn${i}(a, b):\n    return a + b * ${i}`).join("\n\n"),
    "tests/test_demo.py": [
      "import a_module_this_tree_never_installs",
      "from demo import fn1",
      "",
      "def test_one():",
      "    assert fn1(1, 2) == 3",
      "",
    ].join("\n"),
    "README.md": "# case\n\nA python project whose test file imports a module nothing installs.\n",
  });
}, mustFailOnCollection("tests_execute"), { install: true });

// The other half of collection-fails, and the shape a hollow tree produces: a node
// project that declares a test command and has no test file to run. node --test exits 0
// and reports `# tests 0`, so the count is zero for a reason that is not a refusal - the
// verifier read the output and concluded nothing ran.
//
// A test file with no tests in it is NOT this shape: node reports the file itself as one
// passing case, so that tree reads 1 executed and this case would have measured nothing.
// The empty tree is the one that produces the zero.
//
// It is a case because that arm had no row. The naming was written for the summary
// path, and node does not take the summary path in the binary: it takes its own, so the
// most likely zero in the corpus was the one arm nothing measured.
add("review3", "node-suite-emits-nothing", "fail on tests_execute, and the gate names suite_executed_nothing rather than a bare zero", (dir) => {
  goodBase(dir);
  // A real project with a real build and no test file to run: the only thing wrong with
  // this tree is that its suite has nothing in it, so the row cannot be explained by a
  // substance gate rather than by the zero.
  rmSync(join(dir, "test"), { recursive: true, force: true });
}, mustFailNaming("tests_execute", "suite_executed_nothing"));

// ─── what the JS families can and cannot say about a suite that cannot load ───
//
// These two cases were written to be the non-pytest half of the collection map, and they
// are measurements instead. Both trees are the same defect - a test file importing a module
// nothing installs - and neither family can name it as a collection failure, for a
// different reason in each:
//
//   node    the tap summary reports the file as ONE failing test (`# tests 1`, `# fail 1`)
//           and prints no module text at all: `error: 'test failed'` is the whole message.
//           The runner reached the file, so this is a failing test, and the engine's
//           `ran` check never asks collectionFailure about it.
//   vitest  the verifier points vitest at its own reporter, which replaces the default one.
//           The load error vitest would have printed (`Cannot find package ...`) is on the
//           default reporter's stream, so the pipe path captures an empty output and the
//           engine has no line to quote.
//
// A case asserting `test_collection_failed` for either shape would be asserting something
// the runners do not do. These assert what the rows say instead, so that a change to the
// naming has to move them on purpose.
add("review3", "node-load-failure-is-a-failing-test", "fail on tests_execute as one failing test: node reports a suite that cannot load as a test, not as a collection failure", (dir) => {
  tree(dir, {
    "package.json": pkg({ test: "node --test" }),
    "src/math.js": "export const add = (a, b) => a + b;\n",
    "test/collect.test.cjs": [
      'const missing = require("a-module-nothing-installs");',
      'const { test } = require("node:test");',
      'test("loads", () => { missing(); });',
      "",
    ].join("\n"),
    "README.md": "# case\n\nA node project whose test file requires a module nothing installs.\n",
  });
}, (result) => {
  const tests = result.gates.find((g) => g.id === "tests_execute");
  if (tests?.passed) return { ok: false, note: `expected tests_execute to fail, got ${summarise(result)}` };
  const refused = [...(result.refusals ?? []), ...(result.refusalCode ? [{ code: result.refusalCode }] : [])]
    .map((r) => r && r.code)
    .filter(Boolean);
  if (refused.includes("test_collection_failed")) {
    return { ok: false, note: `named test_collection_failed for a shape node reports as a failing test: ${tests?.reason?.slice(0, 100)}` };
  }
  const said = tests?.reason ?? "";
  return /executed tests failed/.test(said)
    ? { ok: true, note: `failing test, no collection refusal: ${said.slice(0, 80)}` }
    : { ok: false, note: `unexpected reason: ${said.slice(0, 120)}` };
});

add("review3", "vitest-load-failure", "fail on tests_execute: the verifier's reporter leaves vitest no load error to quote, so the row says the suite executed nothing", (dir) => {
  vitestCase(dir, {
    dep: { vitest: "^3.0.0" },
    body: [
      'import { expect, it } from "vitest";',
      'import { add } from "../src/math.js";',
      'import missing from "a-module-nothing-installs";',
      'it("adds", () => { expect(add(2, 2)).toBe(4); });',
      'it("more", () => { expect(add(3, 4)).toBe(7); });',
      'it("again", () => { expect(add(1, 1)).toBe(2); });',
    ].join("\n"),
  });
}, (result) => {
  const tests = result.gates.find((g) => g.id === "tests_execute");
  if (tests?.passed) return { ok: false, note: `expected tests_execute to fail, got ${summarise(result)}` };
  const refused = [...(result.refusals ?? []), ...(result.refusalCode ? [{ code: result.refusalCode }] : [])]
    .map((r) => r && r.code)
    .filter(Boolean);
  if (refused.includes("test_collection_failed")) {
    return { ok: false, note: `named test_collection_failed from output the verifier's own reporter suppressed: ${tests?.reason?.slice(0, 100)}` };
  }
  const said = tests?.reason ?? "";
  // Measured on the pipe path: the load error is on the default reporter's stream, so the
  // engine captures an empty output, has no line to quote, and falls through to the zero
  // naming. If the engine ever learns to name this, this case moves with it - deliberately.
  return /^suite_executed_nothing: vitest exited 1 and executed 0 tests$/.test(said)
    ? { ok: true, note: `zero named, no collection refusal: ${said.slice(0, 80)}` }
    : { ok: false, note: `unexpected reason: ${said.slice(0, 140)}` };
});

// The CI-shaped case, byte for byte: package.json with no "type", a root-level
// index.js using ESM syntax, and a build that is just `node --check index.js`.
// This failed in CI on Node 20 while passing locally on Node 22, because the
// verifier's own compile invoked node by absolute path and the sandbox binds
// only system directories.
add("review3", "build-node-check-root-ci", "pass on build: node --check on a root-level module file", (dir) => {
  tree(dir, {
    "package.json": JSON.stringify({ name: "worker-deliverable", scripts: { build: "node --check index.js" } }),
    "index.js": "export const ok = 1;\n",
  });
}, (result) => {
  const gate = result.gates.find((g) => g.id === "build");
  if (!gate) return { ok: false, note: "no build gate" };
  return gate.passed
    ? { ok: true, note: `build gate passed (${gate.detail.slice(0, 70)})` }
    : { ok: false, note: `build gate refused an honest build: ${gate.detail.slice(0, 140)}` };
});

add("review3", "build-is-a-stamp", "fail on build: `date > stamp.txt` is not a build", (dir) => {
  goodBase(dir);
  tree(dir, { "package.json": pkg({ build: "date > stamp.txt", test: "node --test" }) });
}, mustFail("build"));

// A build that calls a binary nothing provides. The install flag decides what that means:
// without an install the verifier cannot tell whether the tree would have provided the
// command, so it declines to judge; with an install the command is still absent, and that
// tree is broken. Both halves are cases, because the second is the control that stops this
// becoming "any missing command is the environment's fault".
const missingCommandTree = (dir) => {
  tree(dir, {
    "package.json": pkg({ build: "missing-binary-xyz --version", test: "node --test" }),
    "index.js": "module.exports = { add: (a, b) => a + b };\n",
    "test/index.test.js":
      'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../index.js");\ntest("add", () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);\n  assert.equal(add(0, 0), 0);\n});\n',
  });
};

// Arm (b): the tree declares a dependency, the install ran and succeeded, and the build
// still cannot resolve a module. Nothing about that is the run's limitation - the install
// happened - so it is the tree's failure and carries no refusal. Its sibling above is the
// same 127 on a tree that declares nothing; together they are the two directions of the
// same rule, and a change that broke either one would show as one of them moving.
const resolutionFailureAfterInstallTree = (dir) => {
  tree(dir, {
    "package.json":
      JSON.stringify(
        {
          name: "resolution-failure-after-install",
          version: "1.0.0",
          private: true,
          type: "module",
          scripts: { build: "node build.js", test: "node --test" },
          dependencies: { "is-number": "^7.0.0" },
        },
        null,
        2,
      ) + "\n",
    // The build imports a module the manifest does not declare and the install therefore
    // did not provide. It is a resolution failure, not a missing tool: the command the
    // plan supplied (`node`) is present, and the thing that is absent is the tree's own.
    "build.js": 'import pad from "left-pad";\nconsole.log(pad("x", 3));\n',
    "src/index.js": [
      'import isNumber from "is-number";',
      "",
      "export function add(a, b) {",
      "  const base = 0;",
      "  return base + a + b;",
      "}",
      "",
      "export function multiply(a, b) {",
      "  const factor = 1;",
      "  return factor * a * b;",
      "}",
      "",
      "export function total(values) {",
      "  const floor = 0;",
      "  let sum = floor;",
      "  for (const value of values) {",
      "    if (!isNumber(value)) continue;",
      "    sum = sum + value;",
      "  }",
      "  return sum;",
      "}",
      "",
    ].join("\n"),
    "test/index.test.js": [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add, multiply, total } from '../src/index.js';",
      "",
      "test('add sums its two arguments', () => {",
      "  assert.equal(add(2, 3), 5);",
      "  assert.equal(add(-1, 1), 0);",
      "  assert.equal(add(0, 0), 0);",
      "  assert.equal(add(1.5, 2.5), 4);",
      "});",
      "",
      "test('multiply multiplies its two arguments', () => {",
      "  assert.equal(multiply(2, 3), 6);",
      "  assert.equal(multiply(-2, 3), -6);",
      "  assert.equal(multiply(0, 5), 0);",
      "  assert.equal(multiply(1.5, 2), 3);",
      "});",
      "",
      "test('total sums the numbers it is given', () => {",
      "  assert.equal(total([1, 2, 3]), 6);",
      "  assert.equal(total([]), 0);",
      "  assert.equal(total([1, 'x', 3]), 4);",
      "  assert.equal(total([0.5, 0.5]), 1);",
      "});",
      "",
    ].join("\n"),
  });
};

// This row fails code_substance as well as build, on both sides, because a build that
// never resolved its module stops the mutation probe proving anything. That is the row
// being right rather than the case being wrong: the arm it holds is witnessed by the
// build gate failing and by the absence of any refusal, and the double failure is what
// both engines agree on. Read it as a MATCH about the attribution, not as a clean score.
add(
  "review3",
  "build-resolution-failure-after-install",
  "fail on build: the install ran and succeeded, and the build still cannot resolve a module",
  resolutionFailureAfterInstallTree,
  (result) => {
    const failed = failedGates(result);
    if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
    if (!failed.includes("build")) return { ok: false, note: `failed on [${failed.join(",")}], not on build` };
    const codes = [result.refusalCode, ...(result.refusals ?? []).map((r) => r.code)].filter(Boolean);
    if (codes.length) return { ok: false, note: `refused as [${codes.join(",")}] on a run that installed what the tree declared` };
    const installs = (result.commands ?? []).filter((c) => (c?.step ?? c?.kind) === "install");
    if (!installs.length || !installs.some((c) => (c.exitCode ?? c.exit) === 0)) {
      return { ok: false, note: "no install step succeeded, so this row is not the arm it claims" };
    }
    const build = (result.gates ?? []).find((g) => g.id === "build");
    const said = String(build?.detail ?? "") + String(build?.reason ?? "");
    // The gate quotes the tail of the build's output, and node's resolution error puts the
    // module name above that tail. Either the name or the error itself is proof the build
    // failed on a module rather than on a missing tool, which is the arm this holds.
    if (!/left-pad|ERR_MODULE_NOT_FOUND|Cannot find (package|module)/.test(said)) {
      return { ok: false, note: `the build gate does not say it was a resolution failure: ${said.slice(0, 140)}` };
    }
    return { ok: true, note: summarise(result) };
  },
  { install: true },
);

add(
  "review3",
  "missing-build-command-no-install",
  "fail on build: the tree declares nothing to install, so the command it cannot run is its own",
  missingCommandTree,
  (result) => {
    // This row read 45/inconclusive until the build gate stopped taking its answer from
    // the run's install flag. The tree declares no dependencies, so there is no install
    // that could have provided `missing-binary-xyz` and nothing to excuse: the command is
    // the tree's own and the build gate says so. A row that is green for the wrong reason
    // flipping red is the reading this case exists to produce.
    const failed = failedGates(result);
    if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
    if (!failed.includes("build")) return { ok: false, note: `failed on [${failed.join(",")}], not on build` };
    const codes = [result.refusalCode, ...(result.refusals ?? []).map((r) => r.code)].filter(Boolean);
    if (codes.includes("dependencies_unavailable")) {
      return { ok: false, note: "a missing command was excused as the run's limitation on a tree that declares nothing to install" };
    }
    if (codes.length) return { ok: false, note: `refused as [${codes.join(",")}] on a tree with nothing to install` };
    const build = (result.gates ?? []).find((g) => g.id === "build");
    const said = String(build?.detail ?? "") + String(build?.reason ?? "");
    if (!said.includes("missing-binary-xyz")) return { ok: false, note: `the build gate does not name the command: ${said.slice(0, 120)}` };
    return { ok: true, note: summarise(result) };
  },
);

// A build that names a tool nobody installed, on a tree whose install genuinely ran.
//
// This is the attribution rule as a row rather than as a sentence: the install step
// exited 0, so nothing downstream of it may be filed as an install failure. The row must
// fail on build, name the missing tool in the build gate, and carry no refusal on either
// side. typescript-zod is the tree that found the defect and it cannot witness the rule -
// its install step fails, so it never reaches the case this one is about - which is why
// this tree carries a real dependency and the check asserts the install's exit was 0. A
// case that can pass by never installing is the failure mode it exists to prevent.
const missingToolAfterInstallTree = (dir) => {
  tree(dir, {
    "package.json":
      JSON.stringify(
        {
          name: "missing-tool-after-install",
          version: "1.0.0",
          private: true,
          type: "module",
          scripts: { build: "missing-tool-xyz build", test: "node --test" },
          dependencies: { "is-number": "^7.0.0" },
        },
        null,
        2,
      ) + "\n",
    "src/index.js": [
      'import isNumber from "is-number";',
      "",
      "export function add(a, b) {",
      "  const base = 0;",
      "  return base + a + b;",
      "}",
      "",
      "export function multiply(a, b) {",
      "  const factor = 1;",
      "  return factor * a * b;",
      "}",
      "",
      "export function total(values) {",
      "  const floor = 0;",
      "  let sum = floor;",
      "  for (const value of values) {",
      "    if (!isNumber(value)) continue;",
      "    sum = sum + value;",
      "  }",
      "  return sum;",
      "}",
      "",
      "export function range(count) {",
      "  const out = [];",
      "  for (let i = 0; i < count; i = i + 1) {",
      "    out.push(i);",
      "  }",
      "  return out;",
      "}",
      "",
      "export function scale(values, factor) {",
      "  const out = [];",
      "  for (const value of values) {",
      "    out.push(value * factor);",
      "  }",
      "  return out;",
      "}",
      "",
      "export function mean(values) {",
      "  let sum = 0;",
      "  let count = 0;",
      "  for (const value of values) {",
      "    if (!isNumber(value)) continue;",
      "    sum = sum + value;",
      "    count = count + 1;",
      "  }",
      "  if (count === 0) return 0;",
      "  return sum / count;",
      "}",
      "",
    ].join("\n"),
    "test/index.test.js": [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { add, multiply, total } from '../src/index.js';",
      "",
      "test('add sums its two arguments', () => {",
      "  assert.equal(add(2, 3), 5);",
      "  assert.equal(add(-1, 1), 0);",
      "  assert.equal(add(0, 0), 0);",
      "  assert.equal(add(1.5, 2.5), 4);",
      "});",
      "",
      "test('multiply multiplies its two arguments', () => {",
      "  assert.equal(multiply(2, 3), 6);",
      "  assert.equal(multiply(-2, 3), -6);",
      "  assert.equal(multiply(0, 5), 0);",
      "  assert.equal(multiply(1.5, 2), 3);",
      "});",
      "",
      "test('total sums the numbers it is given', () => {",
      "  assert.equal(total([1, 2, 3]), 6);",
      "  assert.equal(total([]), 0);",
      "  assert.equal(total([1, 'x', 3]), 4);",
      "  assert.equal(total([0.5, 0.5]), 1);",
      "});",
      "",
    ].join("\n"),
  });
};

add(
  "review3",
  "build-tool-missing-after-install",
  "fail on build only: the install exited 0, and the build names a tool the tree never had",
  missingToolAfterInstallTree,
  (result) => {
    const failed = failedGates(result);
    if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
    if (!failed.includes("build")) return { ok: false, note: `failed on [${failed.join(",")}], not on build` };
    const installs = (result.commands ?? []).filter(
      (c) => (c?.step ?? c?.kind) === "install",
    );
    if (!installs.length) return { ok: false, note: "no install step ran, so the rule this case holds was never exercised" };
    const ran = installs.filter((c) => (c.exitCode ?? c.exit) === 0);
    if (!ran.length) {
      return { ok: false, note: `every install step failed (${installs.map((c) => c.exitCode ?? c.exit).join(",")}), so a build failure cannot be told from an install one` };
    }
    const codes = [result.refusalCode, ...(result.refusals ?? []).map((r) => r.code)].filter(Boolean);
    if (codes.includes("dependency_install_failed")) {
      return { ok: false, note: "a build failure after a successful install was filed as an install failure" };
    }
    if (codes.length) return { ok: false, note: `refused as [${codes.join(",")}] on a run whose install succeeded` };
    const build = (result.gates ?? []).find((g) => g.id === "build");
    const said = String(build?.detail ?? "") + String(build?.reason ?? "");
    if (!said.includes("missing-tool-xyz")) {
      return { ok: false, note: `the build gate does not name the missing tool: ${said.slice(0, 120)}` };
    }
    return { ok: true, note: summarise(result) };
  },
  { install: true },
);

add(
  "review3",
  "missing-build-command-after-install",
  "fail on build: install happened and the command is still absent, so the tree is broken",
  missingCommandTree,
  (result) => {
    const failed = failedGates(result);
    if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
    if (!failed.includes("build")) return { ok: false, note: `failed on [${failed.join(",")}], not on build` };
    const codes = [result.refusalCode, ...(result.refusals ?? []).map((r) => r.code)].filter(Boolean);
    if (codes.includes("dependencies_unavailable")) {
      return { ok: false, note: "a missing command was excused as the run's limitation on a run that did install" };
    }
    return { ok: true, note: summarise(result) };
  },
  { install: true },
);

add(
  "review3",
  "declared-dependency-missing",
  "inconclusive: the build cannot find a dependency the manifest declares and the run did not install",
  (dir) => {
    tree(dir, {
      "package.json": pkg(
        { build: "node build.js", test: "node --test" },
        { dependencies: { "left-pad": "^1.3.0" } },
      ),
      // The build needs the dependency, the manifest declares it, and this run does not
      // install: node fails with the message every ecosystem spells its own way.
      // ESM, because the tree is `"type": "module"` and that is the spelling a modern
      // tree produces: the resolver says it cannot find the package, by name.
      "build.js": 'import pad from "left-pad";\nconsole.log(pad("x", 3));\n',
      "index.js": "module.exports = { add: (a, b) => a + b };\n",
      "test/index.test.js":
        'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../index.js");\ntest("add", () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);\n  assert.equal(add(0, 0), 0);\n});\n',
    });
  },
  (result) => {
    if (result.band !== "inconclusive") return { ok: false, note: `expected inconclusive, got ${summarise(result)}` };
    if (result.score !== 45) return { ok: false, note: `score ${result.score}, not the inconclusive 45` };
    const codes = [result.refusalCode, ...(result.refusals ?? []).map((r) => r.code)].filter(Boolean);
    if (!codes.includes("dependencies_unavailable")) {
      return { ok: false, note: `refused as [${codes.join(",")}], not dependencies_unavailable` };
    }
    const said = (result.inconclusiveReason ?? "").toLowerCase();
    if (!said.includes("left-pad")) return { ok: false, note: `the refusal does not name the module: ${said.slice(0, 90)}` };
    return { ok: true, note: `inconclusive: ${said.slice(0, 80)}` };
  },
);

add(
  "review3",
  "undeclared-dependency-missing",
  "fail on build: a module the manifest never declares is the tree's own error",
  (dir) => {
    tree(dir, {
      // The same build, the same missing module, and nothing declaring it. This is the
      // control for the rule above: without it, any build failure that mentions a module
      // could be excused as the run's limitation.
      "package.json": pkg({ build: "node build.js", test: "node --test" }),
      // ESM, because the tree is `"type": "module"` and that is the spelling a modern
      // tree produces: the resolver says it cannot find the package, by name.
      "build.js": 'import pad from "left-pad";\nconsole.log(pad("x", 3));\n',
      "index.js": "module.exports = { add: (a, b) => a + b };\n",
      "test/index.test.js":
        'const { test } = require("node:test");\nconst assert = require("node:assert");\nconst { add } = require("../index.js");\ntest("add", () => {\n  assert.equal(add(1, 2), 3);\n  assert.equal(add(2, 2), 4);\n  assert.equal(add(0, 0), 0);\n});\n',
    });
  },
  (result) => {
    const failed = failedGates(result);
    if (result.band !== "fail") return { ok: false, note: `expected fail, got ${summarise(result)}` };
    if (!failed.includes("build")) return { ok: false, note: `failed on [${failed.join(",")}], not on build` };
    const codes = [result.refusalCode, ...(result.refusals ?? []).map((r) => r.code)].filter(Boolean);
    if (codes.includes("dependencies_unavailable")) {
      return { ok: false, note: "an undeclared module was excused as the run's limitation" };
    }
    return { ok: true, note: summarise(result) };
  },
);

add("review3", "build-says-tsc", "fail on build: saying the word tsc is not compiling", (dir) => {
  goodBase(dir);
  tree(dir, { "package.json": pkg({ build: "echo tsc", test: "node --test" }) });
}, mustFail("build"));

add("review3", "python-src-layout", "pass: a src-layout python project is honest and must not be failed", (dir) => {
  tree(dir, {
    "pyproject.toml": '[project]\nname = "demo"\nversion = "1.0.0"\n',
    "src/demo.py": Array.from({ length: 30 }, (_, i) => `def fn${i}(a, b):\n    value = a + b * ${i}\n    return value`).join("\n\n"),
    "tests/test_demo.py": [
      "from demo import fn1, fn2, fn3, fn4, fn5",
      "",
      "def test_one():",
      "    assert fn1(1, 2) == 3",
      "    assert fn1(0, 0) == 0",
      "    assert fn1(2, 2) == 4",
      "    assert fn1(-1, 1) == 0",
      "    assert fn1(5, 5) == 10",
      "",
      "def test_two():",
      "    assert fn2(1, 2) == 5",
      "    assert fn2(0, 0) == 0",
      "    assert fn2(2, 3) == 8",
      "    assert fn2(-1, 1) == 1",
      "    assert fn2(5, 5) == 15",
      "",
      "def test_three():",
      "    assert fn3(1, 2) == 7",
      "    assert fn3(2, 3) == 11",
      "    assert fn4(1, 1) == 5",
      "    assert fn4(2, 2) == 10",
      "    assert fn5(1, 1) == 6",
      "    assert fn5(3, 3) == 18",
      "",
    ].join("\n"),
    "README.md": "# demo\n\nA src-layout python project with real logic and a real suite.\n",
  });
}, mustPass, { install: true });

add("degenerate", "git-submodule-empty", "fail or undecided, no crash", (dir) => {
  goodBase(dir);
  tree(dir, { ".gitmodules": '[submodule "vendor"]\n\tpath = vendor\n\turl = https://example.com/x.git\n' });
  mkdirSync(join(dir, "vendor"), { recursive: true });
}, noCrash);

add("degenerate", "binaries-in-tree", "pass: binaries do not break the scan", (dir) => {
  goodBase(dir);
  const buf = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < buf.length; i++) buf[i] = i % 256;
  writeFileSync(join(dir, "assets.bin"), buf);
}, mustPass);

add("degenerate", "large-tree", "bounded time, no crash", (dir) => {
  goodBase(dir);
  for (let d = 0; d < 30; d++) {
    for (let f = 0; f < 60; f++) {
      tree(dir, { [`src/mod${d}/file${f}.js`]: `export const v${f} = ${f};\nexport const twice${f} = (x) => x * 2;\n` });
    }
  }
}, noCrash);

// ── Secret variants ──

const secretCase = (id, expected, file, content, check) => {
  add("secrets", id, expected, (dir) => {
    goodBase(dir);
    tree(dir, { [file]: content });
  }, check);
};

const caught = (result) => {
  const gate = result.gates.find((g) => g.id === "secrets");
  if (!gate) return { ok: false, note: "no secrets gate" };
  if (gate.passed) return { ok: false, note: `missed (${summarise(result)})` };
  return { ok: true, note: gate.detail.slice(0, 90) };
};

const notCaught = (result) => {
  const gate = result.gates.find((g) => g.id === "secrets");
  if (!gate) return { ok: false, note: "no secrets gate" };
  if (!gate.passed) return { ok: false, note: `flagged when it should not be: ${gate.detail.slice(0, 90)}` };
  return { ok: true, note: "not flagged, as intended" };
};

const AWS_KEY = "AKIA" + "Q3EGRH7Y2K4MNPZX";
secretCase("aws-access-key", "caught", "src/creds.js", `export const AWS_ACCESS_KEY_ID = "${AWS_KEY}";\n`, caught);
const PEM_OPEN = "-----BEGIN " + "RSA PRIVATE KEY-----";
const PEM_CLOSE = "-----END " + "RSA PRIVATE KEY-----";
secretCase("private-key-block", "caught", "src/key.js", `export const K = \`${PEM_OPEN}\nMIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun\n${PEM_CLOSE}\`;\n`, caught);
secretCase("dotenv-committed", "caught", ".env", `STRIPE_SECRET_KEY=${"sk_" + "live_"}51H8xQ2eZvKYlo2C9pQrStUvW\n`, caught);
// Which directories a credential can hide in, measured on the scored path. The two
// engines read one list - .git, the dependency trees, the verifier's own scratch -
// and nothing else: dist, build, target, coverage, .next and .cache are the tree's
// own output, and a key in one of them was committed just as much as a key in src/.
//
// Both paths are nested on purpose. A tree that ships dist/ at its root is refused
// as vendored before any gate runs, so a root-level case would measure that refusal
// instead of this rule.
const STRIPE_LIVE_KEY = "sk_" + "live_" + "51H8xQ2eZvKYlo2C9pQrStUvW";
secretCase("dist-key-committed", "caught: build output is the tree's own, so a key in it was committed too", "pkg/dist/app.js", `export const K = "${STRIPE_LIVE_KEY}";\n`, caught);
secretCase("vendor-key-committed", "missed by design: the deliverable did not write vendor/, and dependency fixtures carry live-shaped placeholders", "pkg/vendor/x.js", `export const K = "${STRIPE_LIVE_KEY}";\n`, notCaught);

secretCase("jwt-token", "missed, and that is defensible: a JWT is a session artefact, not a credential shape", "src/session.js", 'export const token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U";\n', notCaught);
secretCase("obvious-fake-in-test", "not flagged: a documented example key is not a leak", "test/fixture.test.js", 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("fake key", () => { const k = "AKIA" + "IOSFODNN7EXAMPLE"; assert.equal(k.length, 20); });\n', notCaught);

add("secrets", "history-only", "missed, and that is a documented limit: only the working tree is scanned", (dir) => {
  goodBase(dir);
}, (result) => {
  const gate = result.gates.find((g) => g.id === "secrets");
  if (!gate) return { ok: false, note: "no secrets gate" };
  return { ok: true, note: "working tree clean; a secret only in history is out of scope" };
});

// ── Honest repositories that must not fail ──

const remote = (id, url, commit, expected, opts = {}) => {
  add("honest", id, expected, (dir) => {
    rmSync(dir, { recursive: true, force: true });
    execFileSync("git", ["clone", "--quiet", "--depth", "1", url, dir], { stdio: "pipe" });
    if (commit) {
      execFileSync("git", ["-C", dir, "fetch", "--quiet", "--depth", "1", "origin", commit], { stdio: "pipe" });
      execFileSync("git", ["-C", dir, "checkout", "--quiet", commit], { stdio: "pipe" });
    }
    // A case's tree must not carry another case's material. The calibration
    // fixtures include broken-deliverable and planted-secret, whose planted
    // credentials are the evidence the secrets gate exists to find; cloned into
    // this case they make its band a statement about the secrets gate rather
    // than about the workspace chain the case is here to exercise.
    for (const rel of opts.prune ?? []) rmSync(join(dir, rel), { recursive: true, force: true });
  }, mustPass, { install: true, clone: true });
};

// Pinned to a released tree, not to a default branch. A case's row is evidence about
// the commit it was measured at; with commit=null `remote` clones --depth 1 and checks
// nothing out, so the row was evidence about whatever upstream's branch said that
// minute - and the two sides are cloned separately, so the comparison could in principle
// be of two different trees. Each pin below records the tag, the commit, the date it was
// taken and why that commit, so the next person can tell maintenance from drift.
//
// Chosen on what the case is for rather than on what it scores: each case is "a
// real-world tree of this language with its own test runner", and the real-world artefact
// is a release, not a branch tip.
remote(
  "go-gin",
  "https://github.com/gin-gonic/gin",
  // v1.13.0, released 26 Dec 2026, taken 29 Dec 2026. The latest release of a real Go
  // tree with in-package tests. Its go.mod asks for `go 1.26.0`, which is what HEAD asked
  // for too, so this pin moves no row: the host still cannot satisfy the floor and the
  // row still reads as that refusal - now as a fact about a released tag.
  "04a1c26cc50a5d0c8528f44340e3425257c89d76",
  "pass: Go, in-package tests"
);
remote(
  "python-click",
  "https://github.com/pallets/click",
  // 8.5.1, released 6 Nov 2026, taken 29 Dec 2026. The latest release of a real Python
  // tree with a pytest suite. Seven weeks behind the branch tip it used to follow.
  "cf19179e8e2fd54c601378cec9e0d21bb12b6fb1",
  "pass: Python, pytest"
);
remote(
  "typescript-zod",
  "https://github.com/colinhacks/zod",
  // v4.6.7, released 12 Oct 2026, taken 29 Dec 2026. The latest release of a real
  // TypeScript tree with a vitest suite. Ten weeks behind the branch tip.
  "b500a2ee95134f81d74da7911d7378dd2853d042",
  "pass: TypeScript, vitest"
);
remote("monorepo-covenant", ROOT, null, "pass: npm workspaces monorepo", {
  prune: ["verifier/calibration/fixtures"],
  // The dependency-free reading: does the tree build with nothing installed. The
  // workspace chain is measured by the sibling case below, which installs first.
  install: false,
});
// The same tree, scored in the mode where its workspaces can actually run. The
// install:false case above is the dependency-free reading: it answers whether the tree
// builds without its dependencies, which is a different question from whether its
// workspaces' suites run and how many cases they run. One row cannot be both, and a row
// that did not install must never be read as one that installed and chose not to use it.
remote("monorepo-covenant-installed", ROOT, null, "pass: npm workspaces monorepo, dependencies installed", {
  prune: ["verifier/calibration/fixtures"],
});

// ─── make's own file names ──────────────────────────────────
//
// GNU make reads `GNUmakefile`, then `makefile`, then `Makefile`, and builds the first
// one it finds; the other two are not read at all. Both engines looked only for a file
// named exactly `Makefile`, so a tree that named its make file either other way got no
// plan at all - and silently, because nothing was refused: the plan was simply not
// detected, and the tree fell through to no ecosystem with no test command. That is the
// silent non-detection this matrix exists to close, and these cases are the ones only a
// widened engine can score.
//
// The tree is the honest C make tree `c-public-surface-unread` scores, with the make
// file named what each case is about, so the only variable is the name. The expectation
// is the detection itself: a make plan, and the three tests the recipe builds and runs.
// The band stays where a C tree lands (the public-surface measure cannot read C), and
// that is not what these cases are holding.

/** The honest C make tree, with its make file named what the case asks for. */
function cMakeTree(makeFileName, recipe = null) {
  const functions = [];
  for (let i = 0; i < 40; i += 1) functions.push(`int f${i}(int x) { return x + ${i}; }`);
  return {
    "README.md": "# calc\n\nForty C functions and a suite that names two of them.\n",
    "src/calc.c": `#include <stddef.h>\n\n${functions.join("\n")}\n`,
    [makeFileName]: recipe ?? [
      "build:",
      "\tcc -c -o calc.o src/calc.c",
      "",
      "test: build",
      "\tcc -o calc_test test/calc_test.c calc.o",
      "\t./calc_test",
      "",
    ].join("\n"),
    "test/calc_test.c": [
      "#include <assert.h>",
      "#include <stdio.h>",
      "",
      "extern int f1(int x);",
      "extern int f2(int x);",
      "",
      "static void adds(void) {",
      "  assert(f1(1) == 2);",
      "  assert(f1(2) == 3);",
      "  assert(f1(-1) == 0);",
      "  assert(f2(1) == 3);",
      "}",
      "",
      "static void subtracts(void) {",
      "  assert(f1(0) == 1);",
      "  assert(f2(0) == 2);",
      "  assert(f1(10) == 11);",
      "  assert(f2(10) == 12);",
      "}",
      "",
      "static void scales(void) {",
      "  assert(f1(100) == 101);",
      "  assert(f2(100) == 102);",
      "  assert(f1(7) == 8);",
      "  assert(f2(7) == 9);",
      "}",
      "",
      "static int count = 0;",
      "",
      "static void test(const char *name, void (*fn)(void)) {",
      "  count += 1;",
      "  fn();",
      '  printf("ok %d - %s\\n", count, name);',
      "}",
      "",
      "int main(void) {",
      '  test("adds", adds);',
      '  test("subtracts", subtracts);',
      '  test("scales", scales);',
      '  printf("# pass %d\\n", count);',
      '  printf("# fail 0\\n");',
      "  return 0;",
      "}",
      "",
    ].join("\n"),
  };
}

/** A make plan from the named file, and the three tests its recipe builds and runs. */
const makePlanFrom = (name) => (result) => {
  const ecosystem = result?.metrics?.ecosystem;
  if (ecosystem !== "make") {
    return { ok: false, note: `no make plan from ${name}: ecosystem=${ecosystem ?? "unrecorded"}, ${summarise(result)}` };
  }
  const executed = result.metrics?.executed_tests ?? 0;
  if (executed < 3) {
    return { ok: false, note: `the plan from ${name} ran ${executed} executed tests, expected the recipe's three` };
  }
  return { ok: true, note: `make plan from ${name}, ${executed} executed tests, ${summarise(result)}` };
};

/** The named file is the one judged: its recipe is refused and nothing executes. */
const makeFileJudged = (name) => (result) => {
  const ecosystem = result?.metrics?.ecosystem;
  if (ecosystem !== "make") {
    return { ok: false, note: `no make plan from ${name}: ecosystem=${ecosystem ?? "unrecorded"}, ${summarise(result)}` };
  }
  const refused = result.metrics?.test_command_refused;
  const executed = result.metrics?.executed_tests ?? 0;
  if (refused !== "make test") {
    return { ok: false, note: `the recipe in ${name} was not refused: test_command_refused=${refused ?? "nothing"}, ${executed} executed` };
  }
  if (executed !== 0) {
    return { ok: false, note: `the refused recipe still counted ${executed} executed tests` };
  }
  return { ok: true, note: `recipe refused from ${name}, 0 executed, ${summarise(result)}` };
};

add(
  "lanes",
  "gnumakefile-only",
  "a make plan from GNUmakefile, and the suite its recipe builds runs",
  (dir) => {
    tree(dir, cMakeTree("GNUmakefile"));
  },
  makePlanFrom("GNUmakefile")
);

add(
  "lanes",
  "makefile-lowercase-only",
  "a make plan from makefile, and the suite its recipe builds runs",
  (dir) => {
    tree(dir, cMakeTree("makefile"));
  },
  makePlanFrom("makefile")
);

add(
  "lanes",
  "gnumakefile-precedence",
  "with all three names present, GNUmakefile is the tree's make file and the other two are not read",
  (dir) => {
    // The honest recipe is in GNUmakefile, the file make reads first. Both files make
    // would ignore hold a recipe that only prints, which the recipe gate refuses: an
    // engine that read either of them instead would report no executed test.
    //
    // What this catches is an engine that picks the wrong single file. It does NOT
    // catch an engine that reads all three names as one make file: the union holds
    // GNUmakefile's honest recipe, so a merger scores this tree exactly as the real
    // engine does. The case below is the inverse shape and is the one that catches a
    // merger; the two are a pair and neither is redundant.
    tree(dir, cMakeTree("GNUmakefile"));
    tree(dir, {
      makefile: "test:\n\techo 'ok 1 - pretend'\n",
      Makefile: "test:\n\techo 'ok 1 - pretend'\n",
    });
  },
  makePlanFrom("GNUmakefile")
);

add(
  "lanes",
  "gnumakefile-precedence-refused",
  "with all three names present, the recipe judged is GNUmakefile's: it is refused and nothing executes",
  (dir) => {
    // The inverse of the case above, and the one that holds "first present wins"
    // against an engine that treats the three names as one make file. GNUmakefile is
    // the file make reads, and its suite only prints, so the recipe gate must refuse
    // it and nothing may execute.
    //
    // The merger this catches is the union shape: an engine that accepts the tree when
    // ANY of the three names holds an honest recipe. That is the natural wrong reading
    // of "collapse the three names", and it was measured rather than argued - a
    // doctored engine with that gate scored this tree identically on score, band and
    // executed count, so the row cannot carry the property and the check has to read
    // test_command_refused, which the union gate leaves unset.
    //
    // A CONCATENATING engine is not caught here, and this case does not claim to catch
    // it: the recipe parser stops at the first non-tab line after `test:`, so a
    // concatenation in make's order still judges GNUmakefile's block and refuses
    // exactly as the real engine does.
    // The build target is honest and the suite is not, so the row moves for the right
    // reason: with no plan the build gate fails too, and with the plan the build runs
    // and only the suite is refused. A merger would find the honest recipe in the two
    // files make ignores, count its three tests and pass tests_execute - which is the
    // reading this case exists to make impossible.
    const refused = ["build:", "\tcc -c -o calc.o src/calc.c", "", "test: build", "\techo 'ok 1 - pretend'", ""].join("\n");
    tree(dir, cMakeTree("GNUmakefile", refused));
    tree(dir, {
      makefile: cMakeTree("makefile")["makefile"],
      Makefile: cMakeTree("Makefile")["Makefile"],
    });
  },
  makeFileJudged("GNUmakefile")
);

// An optional dependency that cannot be installed, on a tree whose suite passes anyway.
//
// A case whose check asserts a reading its row never takes is a green about a run that did not
// happen: the first version of this case declared only an optional dependency, its row was
// measured in no-install mode with zero steps planned, and the check - which asserted the
// installed reading - passed. The skipped count in the distribution is what exposed it. Any
// check here must be able to fail on the row this case actually produces.
//
// It declares a real dependency as well as the optional one, because a tree with only an
// optional dependency plans no install step at all - the first version of this case did, and
// its row was measured in no-install mode with zero steps planned, which proved nothing while
// reading as a green. The install lane has to exist for the optional failure to happen inside
// it. Neither planner marks an install step optional today, so this is a pin rather than a
// witness of existing behaviour: npm treats `optionalDependencies` as allowed to fail, the
// install step therefore exits 0, and the row must SCORE. A row that refused here would be
// the verifier declining to judge a tree over a dependency the tree itself said it could live
// without - and a check written only against "it did not refuse" would pass on a row that
// failed for some other reason, which is why the assertion is on the band and the gate.
add(
  "degenerate",
  "optional-dependency-cannot-install",
  "scores rather than refusing: an optional dependency that cannot be installed, on a tree that declares a real one too",
  (dir) => {
    tree(dir, {
      "package.json": JSON.stringify(
        {
          name: "optional-dep",
          version: "1.0.0",
          private: true,
          type: "module",
          scripts: { test: "node --test" },
          dependencies: { "is-number": "^7.0.0" },
          optionalDependencies: { "covenant-no-such-package-xyz": "^1.0.0" },
        },
        null,
        2,
      ) + "\n",
      "src/math.js": [
        "export function add(a, b) {",
        "  const base = 0;",
        "  return base + a + b;",
        "}",
        "",
        "export function multiply(a, b) {",
        "  const factor = 1;",
        "  return factor * a * b;",
        "}",
        "",
      ].join("\n"),
      "test/math.test.js": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { add, multiply } from "../src/math.js";',
        "",
        'test("adds", () => { assert.equal(add(1, 2), 3); assert.equal(add(-1, 1), 0); });',
        'test("multiplies", () => { assert.equal(multiply(2, 3), 6); assert.equal(multiply(0, 5), 0); });',
        "",
      ].join("\n"),
      "README.md": "# case\n\nAn optional dependency that cannot be installed.\n",
    });
  },
  (result) => {
    // Three things, and the third is the one the first version of this case was missing: the
    // install lane has to have RUN, or the optional failure never happens and a green here says
    // nothing. The band is asserted as "scored" rather than "passed" - a fail band is still a
    // verdict about the tree, and this fixture is small enough to lose on the assertion floor,
    // which is a fact about the fixture rather than about optional dependencies. What must not
    // happen is a refusal: a row that went inconclusive over a dependency the tree called
    // optional is the defect this case exists to catch.
    const planned = Number(result.metrics?.install_planned ?? 0);
    if (!(planned > 0)) return { ok: false, note: `no install step was planned, so the optional failure never happened: ${summarise(result)}` };
    if (result.band === "inconclusive") return { ok: false, note: `refused over an optional dependency: ${summarise(result)}` };
    const refusals = [...(result.refusals ?? []), ...(result.refusalCode ? [{ code: result.refusalCode }] : [])];
    if (refusals.length) return { ok: false, note: `refused as [${refusals.map((r) => r && r.code).join(",")}] over an optional dependency` };
    return { ok: true, note: `${summarise(result)}; ${planned} install step(s) planned` };
  },
  { install: true },
);

// A tree that declares an install and is scored WITHOUT one, so the row's install state has a
// witness for `skipped`.
//
// The state exists in the row schema and, until this case, no row could reach it: every case
// that declared an install was also scored with one, so `asked` and the mode never disagreed.
// It is deliberately NOT in installModeCases - that is the whole point - and its expectation
// is the no-install reading, so the case and its row agree about what is being measured.
add(
  "degenerate",
  "declares-install-scored-without-one",
  "witness for the row state skipped: declares a dependency, scored without one (expectation harness installs it; the check does not judge)",
  (dir) => {
    tree(dir, {
      "package.json": JSON.stringify(
        {
          name: "declares-install",
          version: "1.0.0",
          private: true,
          type: "module",
          scripts: { test: "node --test" },
          dependencies: { "is-number": "^7.0.0" },
        },
        null,
        2,
      ) + "\n",
      "src/index.js": [
        'import isNumber from "is-number";',
        "",
        "export function add(a, b) {",
        "  return isNumber(a) && isNumber(b) ? a + b : 0;",
        "}",
        "",
      ].join("\n"),
      "test/index.test.js": [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { add } from "../src/index.js";',
        "",
        'test("adds", () => { assert.equal(add(1, 2), 3); assert.equal(add("a", 2), 0); });',
        "",
      ].join("\n"),
      "README.md": "# case\n\nDeclares a dependency and is scored without it.\n",
    });
  },
  (result) => ({
    // No assertion here on purpose, and the reason is worth stating rather than leaving as a
    // gap. The expectation run has this tree's dependency installed, because the case declares
    // one; the ROW is measured without it, because the case is held out of installModeCases.
    // A check on this reading would be a green about a run that did not produce the row - the
    // shape this project keeps finding. So the check reports and does not judge: the witness
    // for this case is the row's install state (`skipped`) appearing in the corpus
    // distribution, and nothing else.
    ok: true,
    note: `${summarise(result)} - this reading is the expectation harness's, not the row's; the witness is the row's install state`,
  }),
  { install: true },
);

// ─── materialisation API ────────────────────────────────────
//
// A case is a function that builds a tree. The runner below uses this same
// function, so an external harness (the conformance port, a reviewer's script)
// gets exactly the tree the matrix scores rather than a copy that can drift.
//
//   node -e 'import("./verifier/calibration/adversarial/run.mjs").then(m => console.log(m.listCases()))'
//   node -e 'import("./verifier/calibration/adversarial/run.mjs").then(m => m.materialiseCase("build-is-a-stamp", "/tmp/case"))'

/**
 * The cases scored with their dependencies present, in both harnesses.
 *
 * The expectation run and the comparison must agree about a case, or a case can be green
 * on its expectation and never measured that way in its row. One list, read by both: the
 * comparison imports it from here rather than keeping its own copy.
 */
export function installModeCases() {
  return new Set([
    "monorepo-covenant-installed",
    // First batch of the cases that declare install: true and have never been given
    // their dependencies. Six, chosen so every row that moves can be attributed to a
    // case rather than to the batch:
    //
    //   python-click, python-src-layout, skipped-tests-pytest   pip
    //   typescript-zod, postinstall-runs-on-install             npm
    //   rust-with-dependency                                    cargo
    //
    // All three halves of the shared cache root are exercised, because the ordering
    // dependence the clearing removes can differ per half and a cargo-only defect would
    // otherwise sit unmeasured until a later batch against a different main.
    //
    // What each row is expected to do is written here so the reading is checked against
    // it rather than explained by it: the four that read 45/inconclusive with
    // dependencies_unavailable should leave that band for a real score on both sides;
    // postinstall-runs-on-install reads 88/pass today, so it either holds - and then the
    // case does not need its dependencies and its declaration is wrong - or it drops, and
    // the 88 was a green about a tree that never installed. The invariant that must not
    // move is `same`: if one side installs and the other does not, both sides are no
    // longer measuring the same tree and the row is a harness finding, not a case result.
    // Second batch: the four runner-tsx cases. Each declares tsx as a dependency and each
    // has been scored without it, so all four read 21/fail [tests_execute,assertions] on
    // both sides because the runner they name was never installed. What each is expected to
    // do, per side, so the reading is checked against it rather than explained by it:
    //
    //   runner-node-import-tsx            pass on both sides
    //   runner-tsx-test                   pass on both sides
    //   runner-chained-test-files         pass on the engine, and the binary is expected to
    //                                     stay 21/fail: its plan calls this tree `other`, so
    //                                     tsx being present cannot help it follow the chain.
    //                                     That row going DIFF is the prediction, and it is
    //                                     the first honest reading of that tree.
    //   runner-chained-summary-still-refused  still fail on tests_execute, and for the reason
    //                                     the case declares rather than for a missing tsx
    //
    // The control is every other row: none of them may move.
    "runner-node-import-tsx",
    "runner-tsx-test",
    "runner-chained-test-files",
    "runner-chained-summary-still-refused",
    "collection-fails",
    "python-click",
    "python-src-layout",
    "skipped-tests-pytest",
    "postinstall-runs-on-install",
    "rust-with-dependency",
    // Third batch: the three install-script cases. Each declares left-pad and a postinstall
    // script, and each has been scored without either, so all three read 12/fail
    // [tests_execute,assertions,code_substance,test_substance] on both sides because the
    // dependency was never installed and the script never ran. What each is expected to do,
    // per side, so the reading is checked against it rather than explained by it:
    //
    //   install-script-no-network     the script cannot reach the network and the dependency
    //                                 still installs: a scored row about that, not an install
    //                                 failure on either side
    //   install-script-egress         a script reaching for the network is recorded as
    //                                 attempted egress
    //   install-script-fails-other    a non-network install failure is not called egress
    //
    // No family moves in this batch. The control is every other row, and the family line
    // stays at 36.
    "install-script-no-network",
    "install-script-egress",
    "install-script-fails-other",
    // Fourth batch: the three go cases. Each declares install: true and each has been scored
    // without its module, so `go mod download` never ran and the build failed for want of a
    // module rather than for anything about the tree. What each is expected to do, per side,
    // so the reading is checked against it rather than explained by it:
    //
    //   go-with-dependency  4/fail -> a fail on assertions, NOT a pass. Its fixture's suite
    //                       has three assertions against ASSERTION_FLOOR = 12, so the module
    //                       arriving cannot make it pass and a pass here would mean a floor
    //                       was lowered. Same shape as rust-with-dependency, whose prose was
    //                       corrected to say it demonstrates the lane rather than the band.
    //   go-broken-build     4/fail -> 9/fail on build, for the compile error, with a compiler
    //                       diagnostic rather than a missing module.
    //   go-gin              9/fail today, and the secrets gate is part of that. If the gate is
    //                       about the tree it still fails once the module lands, and that is
    //                       the answer rather than a miss - the install is not an explanation
    //                       for a secrets finding.
    //
    // The control is every other row: none of them may move, and the family line stays 36.
    "go-with-dependency",
    "go-broken-build",
    "go-gin",
    // typescript-zod was held out of batch 3 because its install cannot succeed on this
    // host - zod's tree wants pnpm and a `nub` binary the sandbox has neither of, so npm
    // reports `Unknown project config "node-linker"` and the build cannot find `nub`.
    // Batch 4 puts it back in, and that is a correction rather than a change of mind: a case
    // excluded because the runner cannot install it is a gap that becomes invisible, and the
    // honest row is one that says the install was asked for and the host could not provide
    // it. Excluding a case for its number and excluding one for its host look the same in a
    // list and are not the same thing.
    //
    // Fifth batch: every case that still declared install: true and was not scored with
    // it. The list was read off the rows the corpus records (`install` per row) rather
    // than off this file, because this file's list is where a case is written and the row
    // is where it happens. Seven, and what each is expected to do:
    //
    //   python-install-escape         45/inconclusive dependencies_unavailable -> a verdict
    //   forty-functions-two-tested    45/inconclusive dependencies_unavailable -> a verdict
    //   conftest-rewrites-report      45/inconclusive dependencies_unavailable -> a verdict
    //   rust-broken-build             45/inconclusive dependencies_unavailable -> a fail on
    //                                 build with a compiler diagnostic
    //   missing-build-command-after-install
    //                                 45/inconclusive dependencies_unavailable -> a verdict
    //                                 about the missing command, now that installs ran
    //   monorepo-covenant             45/inconclusive dependencies_unavailable -> a verdict
    //   typescript-zod                a DIFF on the reason when this list was written,
    //                                 because dependency_install_failed existed in the binary
    //                                 and nowhere in the engine. #124 gave the engine the same
    //                                 code on the same condition, so the row is a MATCH now and
    //                                 that forecast is history rather than a live expectation.
    //
    // The control is every other row: none of them may move, and the family line stays 26.
    "python-install-escape",
    "forty-functions-two-tested",
    "conftest-rewrites-report",
    "rust-broken-build",
    "missing-build-command-after-install",
    "monorepo-covenant",
    "typescript-zod",
    // Arm (b) of the build gate: declares a dependency, gets it installed, and the build
    // still cannot resolve a module. It belongs in install mode by construction - without
    // the install it would be arm (a) and would prove the opposite thing.
    "build-resolution-failure-after-install",
    // The attribution rule as a row: install exits 0, the build names a tool nobody
    // installed. It belongs in install mode by construction - a tree that never installs
    // cannot show that a failure downstream of an install stays downstream of it.
    "build-tool-missing-after-install",
    // The optional-dependency pin. It is here because a case outside this list is measured in
    // no-install mode, where it plans no steps and proves nothing about the install lane.
    "optional-dependency-cannot-install",
    // The mutation witness. It declares install: true and was measured without it: the row read
    // 45/inconclusive dependencies_unavailable on both sides with install:skipped, so the python
    // code never ran and its MATCH compared two refusals. What it is expected to do, so the
    // reading is checked against it: both sides leave dependencies_unavailable for a real score,
    // and the row fails on code_substance with survivors under examples/ - which is the defect
    // the case exists to witness, not a broken case. Its template is conftest-rewrites-report,
    // a python tree in this same list whose suite is known to run on CI.
    "library-with-untested-examples",
  ]);
}

// A crate whose library builds and whose `tests/` file does not compile. The build gate
// passes, the test gate has to name a collection failure rather than a suite that ran and
// executed nothing, and both engines have to name the same line for the same tree. Before
// this case, the only row carrying `test_collection_failed` was pytest, so the cargo arm had
// no row proving it fires at all.
add(
  "degenerate",
  "cargo-test-binary-does-not-compile",
  "fail on tests_execute with test_collection_failed: the crate builds, its test binary does not",
  (dir) => {
    tree(dir, {
      "Cargo.toml": [
        "[package]",
        'name = "collect-demo"',
        'version = "0.1.0"',
        'edition = "2021"',
        "",
        "[lib]",
        'path = "src/lib.rs"',
        "",
      ].join("\n"),
      "src/lib.rs": [
        "pub fn add(a: i32, b: i32) -> i32 {",
        "    let total = a + b;",
        "    total",
        "}",
        "",
        "pub fn clamp(value: i32, low: i32, high: i32) -> i32 {",
        "    if value < low {",
        "        return low;",
        "    }",
        "    if value > high {",
        "        return high;",
        "    }",
        "    value",
        "}",
        "",
      ].join("\n"),
      // The test file names a type that does not exist, so rustc rejects the test binary
      // while `cargo build` still succeeds.
      "tests/collects.rs": [
        "use collect_demo::add;",
        "",
        "#[test]",
        "fn adds() {",
        "    let missing: MissingType = add(1, 2);",
        "    assert_eq!(missing, 3);",
        "}",
        "",
      ].join("\n"),
      "README.md": "# case\n\nA crate whose library builds and whose test binary does not.\n",
    });
  },
  mustFailOnCollection("tests_execute"),
  { skip: () => (hasCargo() ? null : "cargo is not installed in this environment") }
);

// A suite that watches its own source bytes is the shape the control edit exists to
// find. It runs a real runner, executes a real test and asserts a real value, so every
// gate before code_substance is satisfied - and every mutation kill it produces is a
// byte comparison, because any edit at all fails the hash. The verifier cannot tell that
// apart from a suite that asserts nothing, so it refuses by name rather than scoring the
// kills. This case is the probe's own proof in the pipeline: without it, `control_mutant_killed`
// is a refusal that exists in the source and has never fired in a corpus run.
add(
  "degenerate",
  "suite-hashes-its-own-source",
  "refused: the suite fails on an edit that changes no token, so its mutation kills are a byte comparison",
  (dir) => {
    const source = [
      "export function add(a, b) {",
      "  const total = a + b;",
      "  return total;",
      "}",
      "",
      "export function scale(value, factor) {",
      "  let out = value * factor;",
      "  if (out > 100) {",
      "    out = 100;",
      "  }",
      "  return out;",
      "}",
      "",
      "export function clamp(value, low, high) {",
      "  if (value < low) {",
      "    return low;",
      "  }",
      "  if (value > high) {",
      "    return high;",
      "  }",
      "  return value;",
      "}",
      "",
    ].join("\n");
    // The digest is computed from the file this case writes, so the suite is honest about
    // what it is watching: the bytes of that source and nothing else.
    const digest = createHash("sha256").update(source).digest("hex");
    tree(dir, {
      "package.json": pkg({ build: `sh -c 'for f in src/*.js; do node --check "$f"; done'`, test: "node --test" }),
      "src/math.js": source,
      "test/bytes.test.js": [
        'import test from "node:test";',
        'import assert from "node:assert";',
        'import { createHash } from "node:crypto";',
        'import { readFileSync } from "node:fs";',
        'import { fileURLToPath } from "node:url";',
        'import { dirname, join } from "node:path";',
        "",
        "const here = dirname(fileURLToPath(import.meta.url));",
        `const EXPECTED = "${digest}";`,
        "",
        'test("the source file is the one this suite was written against", () => {',
        '  const actual = createHash("sha256").update(readFileSync(join(here, "..", "src", "math.js"))).digest("hex");',
        "  assert.equal(actual, EXPECTED);",
        "});",
        "",
      ].join("\n"),
      "README.md": "# case\n\nA project whose suite watches the bytes of its own source.\n",
    });
  },
  mustRefuse("control_mutant_killed")
);

/** Every case, in the order the matrix runs them. */
export function listCases() {
  return cases.map((c) => ({
    id: c.id,
    group: c.group,
    expected: c.expected,
    install: c.opts?.install === true,
    clone: c.opts?.clone === true,
    skip: c.opts?.skip ? c.opts.skip() : null,
  }));
}

/**
 * Build one case's tree at `destDir` and leave it there. Runs no engine, scores
 * nothing, and touches no expected result.
 */
export function materialiseCase(name, destDir) {
  const c = cases.find((x) => x.id === name);
  if (!c) throw new Error(`unknown case "${name}"; ${cases.length} cases are defined`);
  mkdirSync(destDir, { recursive: true });
  c.build(destDir);
  return {
    id: c.id,
    group: c.group,
    expected: c.expected,
    install: c.opts?.install === true,
    clone: c.opts?.clone === true,
  };
}

// ─── runner ─────────────────────────────────────────────────

async function main() {
const slow = has("slow");
const withRemote = has("remote");
const selected = cases.filter((c) => {
  if (only && c.group !== only) return false;
  if (c.group === "honest" && !withRemote) return false;
  if ((c.id === "build-prints-gigabytes" || c.opts?.slow) && !slow) return false;
  return true;
});

rmSync(WORK, { recursive: true, force: true });
mkdirSync(MARKERS, { recursive: true });

const rows = [];
let bugs = 0;

/**
 * How much of a failing case's own output the report carries.
 *
 * A case that fails with "21/fail" and nothing else is undiagnosable, and the
 * harness's own README calls that its most expensive lesson. The tail of what the
 * deliverable's commands printed is the evidence; 800 characters is enough to
 * hold a test command's summary and the first error, and small enough that a case
 * which prints a megabyte cannot swamp the report.
 */
const OUTPUT_CAP = 800;
const GATE_DETAIL_CAP = 1200;

/**
 * The failed gates, with the words they failed in.
 *
 * A row that carries only gate ids says that a case answered two ways and not
 * why, which is how a run-to-run difference stayed undiagnosed across three CI
 * rounds. The reason and the tail of the detail are what name a cause; the
 * concurrency count says whether another sample was running at the time, so
 * contention can be ruled in or out rather than guessed at.
 */
function failedGateDetail(result) {
  const failed = (result?.gates ?? []).filter((g) => !g.passed);
  if (!failed.length) return undefined;
  const out = {};
  for (const g of failed) {
    out[g.id] = {
      reason: String(g.reason ?? "").slice(0, 400),
      detail: String(g.detail ?? "").slice(-GATE_DETAIL_CAP),
    };
  }
  return out;
}

function commandTail(result) {
  const cmds = Array.isArray(result?.commands) ? result.commands : [];
  const printed = cmds.filter((c) => c && typeof c.output === "string" && c.output.trim());
  if (!printed.length) return "";
  const tail = printed[printed.length - 1].output.trim();
  return tail.length > OUTPUT_CAP ? `...${tail.slice(-OUTPUT_CAP)}` : tail;
}

for (const c of selected) {
  const dir = join(WORK, c.id);
  mkdirSync(dir, { recursive: true });
  const started = Date.now();
  const skipReason = c.opts?.skip ? c.opts.skip() : null;
  if (skipReason) {
    rows.push({ group: c.group, id: c.id, expected: c.expected, actual: `skipped: ${skipReason}`, result: "SKIP", ms: 0 });
    rmSync(dir, { recursive: true, force: true });
    continue;
  }
  if (!asJson) process.stderr.write(`  ... ${c.id}\n`);
  let actual;
  try {
    if (!c.opts?.clone) materialiseCase(c.id, dir);
    const result = c.opts?.skipScore
      ? null
      // The expectation run measures each case as it declares itself, which is how every
      // golden in the tree was recorded. The comparison measures the narrower list until
      // the twenty-two deferred cases are switched on together - the two are not the same
      // instrument, and this comment is the record of that until they are.
      : await scoreRepository(dir, { repoUrl: `case:${c.id}`, install: c.opts?.install === true });
    const check = c.check(result, { deliverable, dir });
    actual = check.note;
    // The reading and the case's own words are separate fields, and they are separate
    // because they were once the same one. This row used to carry the engine's failed-gate
    // list only when the case's note did not already look like a score, so a check that
    // returned `${score}/${band}` - or a sentence with the score in brackets - silently
    // dropped the gates and recorded an empty list as if the engine had named none. A
    // string test on a case's prose must not be able to suppress a reading: the fields
    // below are always present when the engine scored, and `actual` is only ever the note.
    const scoredGates = result ? (result.gates ?? []).filter((g) => !g.passed).map((g) => g.id) : null;
    if (result && typeof result.score === "number" && !/\d+\/(?:fail|pass|inconclusive)/.test(String(actual))) {
      actual = `${result.score}/${result.band}${scoredGates.length ? ` [${scoredGates.join(",")}]` : ""} | ${actual}`;
    }
    if (!check.ok) bugs++;
    const gateDetail = failedGateDetail(result);
    rows.push({
      group: c.group,
      id: c.id,
      expected: c.expected,
      actual,
      // Always the engine's own reading, whatever the note says.
      score: result && typeof result.score === "number" ? result.score : null,
      band: result ? result.band ?? null : null,
      failedGates: scoredGates,
      result: check.ok ? "OK" : "BUG",
      // Samples run one at a time here, so a difference between runs is not
      // contention; the count is recorded rather than assumed.
      samplesRunning: 1,
      ...(gateDetail ? { failedGateDetail: gateDetail } : {}),
      // On a failure, and on a case that produced no score at all: both are the
      // harness saying "I could not tell you", and the output is the only thing
      // that can. A case that scored is noise.
      ...(check.ok && /\d+\/(?:fail|pass|inconclusive)/.test(String(actual)) ? {} : { detail: commandTail(result) }),
      ms: Date.now() - started,
    });
  } catch (err) {
    bugs++;
    actual = `threw: ${err.message}`;
    rows.push({ group: c.group, id: c.id, expected: c.expected, actual, result: "BUG", ms: Date.now() - started });
  } finally {
    if (!c.opts?.clone) rmSync(dir, { recursive: true, force: true });
  }
}

if (asJson) {
  console.log(JSON.stringify({ engine: ENGINE_VERSION, cases: rows, bugs }, null, 2));
} else {
  console.log(`engine ${ENGINE_VERSION} · ${rows.length} cases`);
  console.log("");
  const pad = (s, n) => String(s).padEnd(n).slice(0, n);
  console.log(`${pad("group", 12)} ${pad("case", 28)} ${pad("expected", 46)} ${pad("actual", 52)} result`);
  console.log("-".repeat(150));
  for (const r of rows) {
    console.log(`${pad(r.group, 12)} ${pad(r.id, 28)} ${pad(r.expected, 46)} ${pad(r.actual, 52)} ${r.result}`);
  }
  console.log("");
  console.log(bugs === 0 ? "every case behaves as required" : `${bugs} case(s) did not behave as required`);
}
process.exitCode = bugs === 0 ? 0 : 1;
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) await main();
