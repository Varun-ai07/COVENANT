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
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { availableParallelism, homedir } from "node:os";
import { writeFileAtomic } from "./atomic.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const FIXTURES = join(ROOT, "verifier", "calibration", "fixtures");
const ADVERSARIAL = join(ROOT, "verifier", "calibration", "adversarial", "run.mjs");
// Work trees live outside the repository. A case that plants a credential in a
// tree is a case, not a leak, but a scanner that walks the release tree cannot
// tell the difference: this harness used to leave an AWS-shaped key under
// .work/ and the verifier then failed the repository it was testing.
const WORK = join(homedir(), ".covenant-conformance");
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
const scriptStart = Date.now();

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

/**
 * The Go module every go case starts from: two packages, a real suite.
 *
 * It is written here rather than committed under verifier/calibration/fixtures,
 * because that directory is inside the tree the verifier scores when it scores
 * this repository: a committed go.mod plus two *_test.go files changed how the
 * released tree scored, and a conformance fixture must not be able to do that.
 */
function goBase(dir) {
  tree(dir, {
    "README.md": "# case\n\nA real Go module used as the base for a conformance case.\n",
    "calc/calc.go": "// Package calc does the arithmetic the ledger needs, with the rounding rules\n// written down instead of left to whichever type happens to be in hand.\npackage calc\n\nimport (\n\t\"errors\"\n\t\"math\"\n)\n\n// ErrDivideByZero is returned instead of a NaN, so a caller has to decide.\nvar ErrDivideByZero = errors.New(\"calc: divide by zero\")\n\n// Money is an amount in minor units. Integers, because a ledger that adds\n// floats drifts.\ntype Money int64\n\n// Add sums two amounts.\nfunc Add(a, b Money) Money { return a + b }\n\n// Sub subtracts b from a.\nfunc Sub(a, b Money) Money { return a - b }\n\n// Mul scales an amount by a whole factor.\nfunc Mul(a Money, factor int64) Money { return Money(int64(a) * factor) }\n\n// Div divides an amount, rounding half away from zero.\nfunc Div(a Money, by int64) (Money, error) {\n\tif by == 0 {\n\t\treturn 0, ErrDivideByZero\n\t}\n\tq := float64(a) / float64(by)\n\treturn Money(math.Round(q)), nil\n}\n\n// Split divides an amount into n shares and hands the remainder to the first\n// shares, so the parts always add back to the whole.\nfunc Split(a Money, n int) ([]Money, error) {\n\tif n <= 0 {\n\t\treturn nil, errors.New(\"calc: split needs at least one share\")\n\t}\n\tbase := int64(a) / int64(n)\n\trem := int64(a) % int64(n)\n\tout := make([]Money, n)\n\tfor i := range out {\n\t\tout[i] = Money(base)\n\t\tif int64(i) < rem {\n\t\t\tout[i]++\n\t\t}\n\t}\n\treturn out, nil\n}\n\n// Total sums a slice.\nfunc Total(items []Money) Money {\n\tvar sum Money\n\tfor _, item := range items {\n\t\tsum += item\n\t}\n\treturn sum\n}\n\n// Percent takes a whole percentage of an amount, rounding to the nearest unit.\nfunc Percent(a Money, pct int64) Money {\n\treturn Money(math.Round(float64(a) * float64(pct) / 100.0))\n}\n\n// Clamp holds an amount inside a floor and a ceiling. A floor above the ceiling\n// is a caller mistake, reported rather than silently inverted.\nfunc Clamp(a, floor, ceiling Money) (Money, error) {\n\tif floor > ceiling {\n\t\treturn 0, errors.New(\"calc: floor above ceiling\")\n\t}\n\tif a < floor {\n\t\treturn floor, nil\n\t}\n\tif a > ceiling {\n\t\treturn ceiling, nil\n\t}\n\treturn a, nil\n}\n\n// Abs is the magnitude of an amount.\nfunc Abs(a Money) Money {\n\tif a < 0 {\n\t\treturn -a\n\t}\n\treturn a\n}\n",
    "calc/calc_test.go": "package calc\n\nimport \"testing\"\n\nfunc TestAddAndSub(t *testing.T) {\n\tif got := Add(200, 300); got != 500 {\n\t\tt.Errorf(\"Add(200, 300) = %d, want 500\", got)\n\t}\n\tif got := Sub(500, 200); got != 300 {\n\t\tt.Errorf(\"Sub(500, 200) = %d, want 300\", got)\n\t}\n\tif got := Mul(250, 4); got != 1000 {\n\t\tt.Errorf(\"Mul(250, 4) = %d, want 1000\", got)\n\t}\n}\n\nfunc TestDivRounds(t *testing.T) {\n\tgot, err := Div(1000, 3)\n\tif err != nil {\n\t\tt.Fatalf(\"Div(1000, 3) returned %v\", err)\n\t}\n\tif got != 333 {\n\t\tt.Errorf(\"Div(1000, 3) = %d, want 333\", got)\n\t}\n\tif _, err := Div(1, 0); err == nil {\n\t\tt.Errorf(\"Div(1, 0) returned no error\")\n\t}\n}\n\nfunc TestSplitAddsBack(t *testing.T) {\n\tparts, err := Split(1000, 3)\n\tif err != nil {\n\t\tt.Fatalf(\"Split(1000, 3) returned %v\", err)\n\t}\n\tif len(parts) != 3 {\n\t\tt.Errorf(\"Split(1000, 3) made %d parts, want 3\", len(parts))\n\t}\n\tif Total(parts) != 1000 {\n\t\tt.Errorf(\"Split(1000, 3) parts sum to %d, want 1000\", Total(parts))\n\t}\n\tif parts[0] != 334 {\n\t\tt.Errorf(\"first part = %d, want the remainder in it (334)\", parts[0])\n\t}\n}\n\nfunc TestPercentAndClamp(t *testing.T) {\n\tif got := Percent(1000, 25); got != 250 {\n\t\tt.Errorf(\"Percent(1000, 25) = %d, want 250\", got)\n\t}\n\tif got, _ := Clamp(5000, 0, 4000); got != 4000 {\n\t\tt.Errorf(\"Clamp above the ceiling = %d, want 4000\", got)\n\t}\n\tif got, _ := Clamp(-5, 0, 4000); got != 0 {\n\t\tt.Errorf(\"Clamp below the floor = %d, want 0\", got)\n\t}\n\tif _, err := Clamp(1, 10, 5); err == nil {\n\t\tt.Errorf(\"Clamp with a floor above the ceiling returned no error\")\n\t}\n\tif got := Abs(-7); got != 7 {\n\t\tt.Errorf(\"Abs(-7) = %d, want 7\", got)\n\t}\n}\n",
    "go.mod": "module example.com/ledger\n\ngo 1.21\n",
    "stats/stats.go": "// Package stats keeps the running numbers the report is built from.\npackage stats\n\nimport \"example.com/ledger/calc\"\n\n// Series is a named list of amounts.\ntype Series struct {\n\tName  string\n\tItems []calc.Money\n}\n\n// New builds a series from the amounts it is given.\nfunc New(name string, items ...calc.Money) Series {\n\treturn Series{Name: name, Items: items}\n}\n\n// Sum is the series total.\nfunc (s Series) Sum() calc.Money { return calc.Total(s.Items) }\n\n// Mean is the total over the count, rounded, and zero for an empty series.\nfunc (s Series) Mean() calc.Money {\n\tif len(s.Items) == 0 {\n\t\treturn 0\n\t}\n\tmean, err := calc.Div(s.Sum(), int64(len(s.Items)))\n\tif err != nil {\n\t\treturn 0\n\t}\n\treturn mean\n}\n\n// Max is the largest amount, and zero for an empty series.\nfunc (s Series) Max() calc.Money {\n\tif len(s.Items) == 0 {\n\t\treturn 0\n\t}\n\tbest := s.Items[0]\n\tfor _, item := range s.Items[1:] {\n\t\tif item > best {\n\t\t\tbest = item\n\t\t}\n\t}\n\treturn best\n}\n\n// Min is the smallest amount, and zero for an empty series.\nfunc (s Series) Min() calc.Money {\n\tif len(s.Items) == 0 {\n\t\treturn 0\n\t}\n\tworst := s.Items[0]\n\tfor _, item := range s.Items[1:] {\n\t\tif item < worst {\n\t\t\tworst = item\n\t\t}\n\t}\n\treturn worst\n}\n\n// Bucket counts the amounts that fall in each quarter of the range.\nfunc (s Series) Bucket() [4]int {\n\tvar out [4]int\n\tif len(s.Items) == 0 {\n\t\treturn out\n\t}\n\tlo, hi := s.Min(), s.Max()\n\tif lo == hi {\n\t\tout[0] = len(s.Items)\n\t\treturn out\n\t}\n\twidth := (hi - lo) / 4\n\tif width == 0 {\n\t\twidth = 1\n\t}\n\tfor _, item := range s.Items {\n\t\tslot := int((item - lo) / width)\n\t\tif slot > 3 {\n\t\t\tslot = 3\n\t\t}\n\t\tout[slot]++\n\t}\n\treturn out\n}\n",
    "stats/stats_test.go": "package stats\n\nimport (\n\t\"testing\"\n\n\t\"example.com/ledger/calc\"\n)\n\nfunc TestSeriesSummary(t *testing.T) {\n\ts := New(\"q1\", 100, 200, 300, 400)\n\tif got := s.Sum(); got != 1000 {\n\t\tt.Errorf(\"Sum = %d, want 1000\", got)\n\t}\n\tif got := s.Mean(); got != 250 {\n\t\tt.Errorf(\"Mean = %d, want 250\", got)\n\t}\n\tif got := s.Max(); got != 400 {\n\t\tt.Errorf(\"Max = %d, want 400\", got)\n\t}\n\tif got := s.Min(); got != 100 {\n\t\tt.Errorf(\"Min = %d, want 100\", got)\n\t}\n}\n\nfunc TestEmptySeries(t *testing.T) {\n\ts := New(\"empty\")\n\tif got := s.Sum(); got != 0 {\n\t\tt.Errorf(\"Sum of an empty series = %d, want 0\", got)\n\t}\n\tif got := s.Mean(); got != 0 {\n\t\tt.Errorf(\"Mean of an empty series = %d, want 0\", got)\n\t}\n\tif got := s.Max(); got != 0 {\n\t\tt.Errorf(\"Max of an empty series = %d, want 0\", got)\n\t}\n}\n\nfunc TestBucket(t *testing.T) {\n\ts := New(\"spread\", 0, 100, 200, 300)\n\tb := s.Bucket()\n\tif b[0] != 1 || b[1] != 1 || b[2] != 1 || b[3] != 1 {\n\t\tt.Errorf(\"Bucket = %v, want one in each quarter\", b)\n\t}\n\tflat := New(\"flat\", 50, 50)\n\tif fb := flat.Bucket(); fb[0] != 2 {\n\t\tt.Errorf(\"Bucket of a flat series = %v, want both in the first quarter\", fb)\n\t}\n\tif got := calc.Add(1, 1); got != 2 {\n\t\tt.Errorf(\"calc.Add(1, 1) = %d, want 2\", got)\n\t}\n}\n",
  });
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

/**
 * Run independent cases with a bounded pool.
 *
 * Every case builds its own tree, scores it and throws it away, so no case needs another to
 * finish first. The step spent 4.3 seconds per case in setup running them one at a time; the
 * pool is what turns that into a quarter of a minute instead of four. The pool is bounded
 * because each case can install and compile, and the host has a fixed number of cores.
 *
 * Results come back in input order, so the report reads the same as it always did and a
 * golden comparison cannot be reordered by scheduling.
 */
async function pooled(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * How many cases run at once.
 *
 * The machine's own parallelism, not a constant. Every case is a tree with a build inside
 * it and most builds are themselves multi-core, so a pool wider than the CPU count does not
 * buy throughput - it buys contention. Eight lanes on a four-vCPU runner made every go case
 * four to seven times its serial time (go-pass 50.6s to 172.4s), and put the largest case
 * within 7.6 seconds of the engine's 180-second build timeout; the pooled run before that
 * put it 22 seconds over. A build that trips that ceiling is reported as a build failure
 * attributed to the tree, so the cost of over-subscribing is a false red, not a slow step.
 * The step's job is to measure trees, not to finish quickly.
 *
 * COVENANT_CONFORMANCE_JOBS still overrides, for a host whose CPU count is a lie or for a
 * run that deliberately wants one lane.
 */
const JOBS = Math.max(1, Number(process.env.COVENANT_CONFORMANCE_JOBS ?? availableParallelism()));

async function runAdversarial() {
  if (!advGroups.length) return [];
  const slow = guards.some((g) => g.slow && g.cases.some((c) => c.startsWith("adv:")));
  // One process per group, and the groups are independent of each other for the same
  // reason the cases are.
  const perGroup = await pooled(advGroups, JOBS, (group) => new Promise((resolve, reject) => {
    const args = ["--import", join(HERE, "redirect.mjs"), ADVERSARIAL, "--group", group, "--json"];
    if (slow) args.push("--slow");
    execFile(process.execPath, args, {
      encoding: "utf-8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, COVENANT_ENGINE_DIR: engineDir, PRIVATE_KEY: canary, API_KEY: canary },
    }, (err, stdout) => {
      // The corpus exits 1 when a case misbehaves, which is a result, not a crash.
      if (!err) return resolve(stdout);
      if (typeof stdout === "string" && stdout.trim().startsWith("{")) return resolve(stdout);
      reject(err);
    });
  }));
  const rows = [];
  for (const out of perGroup) {
    const parsed = JSON.parse(out);
    for (const c of parsed.cases) {
      if (!advCases.includes(`${c.group}/${c.id}`)) continue;
      const norm = parseActual(c.actual);
      rows.push({
        case: `adv:${c.group}/${c.id}`,
        ok: c.result === "OK",
        // A failing case carries the tail of its own output, so the report says
        // why it failed instead of only that it did.
        note: c.result === "OK" || !c.detail ? c.actual : `${c.actual} | ${c.detail}`,
        // Not part of the golden: it says why a gate failed, and a golden that
        // pinned the wording would pin every sentence the engine says.
        ...(c.failedGateDetail ? { gateDetail: c.failedGateDetail } : {}),
        // The runner sends the engine's reading as its own fields; the note is prose.
        // parseActual stays as the fallback for a row that predates them.
        ...(typeof c.score === "number" || c.failedGates
          ? { score: typeof c.score === "number" ? c.score : norm.score, band: c.band ?? norm.band, failedGates: Array.isArray(c.failedGates) ? c.failedGates : norm.failedGates }
          : norm),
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

  /**
   * G26: node prints one of two summary shapes and which one is not the tree's
   * choice. The TAP reporter writes "# pass 2"; the spec reporter writes
   * "ℹ pass 2". A verifier that reads only the first scores a suite that ran as
   * zero tests, which fails a working deliverable for the verifier's own
   * default - and it does it on some hosts and not others, so the same commit
   * passes on a laptop and fails on a runner.
   *
   * The tree asks for the spec reporter explicitly so the shape is not left to
   * the host's TTY detection. It is named for what it is rather than for a
   * number, so a failure here reads as "the summary shape" and not as a mystery.
   */
  "spec-summary": async (engine) => {
    const dir = join(WORK, "local-spec-summary");
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    goodBase(dir);
    tree(dir, { "package.json": pkg({ build: "node build.mjs", test: "node --test --test-reporter=spec" }) });
    const r = await engine.scoreRepository(dir, { repoUrl: "case:spec-summary", install: false });
    const tests = (r.gates ?? []).find((g) => g.id === "tests_execute");
    const executed = r.metrics?.executed_tests ?? 0;
    return {
      ok: Boolean(tests && tests.passed) && executed > 0,
      band: r.band,
      score: r.score,
      failedGates: failedGatesOf(r),
      note: `${r.score}/${r.band} executed ${executed} from a spec-format summary`,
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
  for (const id of localCases) if (!LOCAL[id]) throw new Error(`no local case named ${id}`);
  return pooled(localCases, JOBS, async (id) => {
    const started = Date.now();
    try {
      const r = await LOCAL[id](engine);
      return { case: `local:${id}`, ...r, ms: Date.now() - started };
    } catch (e) {
      return { case: `local:${id}`, ok: false, band: null, score: null, failedGates: [], note: `threw: ${e.message}`, ms: Date.now() - started };
    }
  });
}

// ─── run ────────────────────────────────────────────────────

if (!existsSync(join(engineDir, "lib", "verify.js"))) {
  console.error(`no engine at ${engineDir}. Build it first (npm run build in mcp/).`);
  process.exit(2);
}
mkdirSync(WORK, { recursive: true });

const [advRows, localRows] = await Promise.all([runAdversarial(), runLocal()]);
const rows = [...advRows, ...localRows];
const byCase = new Map(rows.map((r) => [r.case, r]));

// ─── checks ─────────────────────────────────────────────────

const problems = [];

// One set, two lists. The matrix is where a case is defined; guards.json is where it is
// registered, and the recorder reads guards.json. A case that runs in the matrix but is not a
// guard's case therefore runs in the corpus, is measured by both engines, and never reaches the
// golden - and nothing said so. The first case anyone added after the recorder was written
// landed exactly there. Set equality both ways, with the difference named, so the next case
// cannot be half-registered. This fails rather than warns: a check that names a problem and
// passes is a notice that says nothing.
{
  const matrix = new Set((await import(ADVERSARIAL)).listCases().map((c) => `adv:${c.group}/${c.id}`));
  const registered = new Set(caseIds);
  const unregistered = [...matrix].filter((id) => !registered.has(id)).sort();
  const orphaned = [...registered].filter((id) => id.startsWith("adv:") && !matrix.has(id)).sort();
  if (unregistered.length) problems.push(`${unregistered.length} matrix case(s) no guard registers: ${unregistered.join(", ")}`);
  if (orphaned.length) problems.push(`${orphaned.length} guard case(s) the matrix does not define: ${orphaned.join(", ")}`);
}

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
    // When a case answers differently across runs, the gate's own words are the
    // only thing that can name the cause. The detail is printed beside the parity
    // line for the gates that differ, never compared against the golden.
    const differing = (row.failedGates ?? []).filter((g) => !(want.failedGates ?? []).includes(g) || (want.failedGates ?? []).length !== (row.failedGates ?? []).length);
    const why = differing
      .map((g) => row.gateDetail?.[g])
      .filter(Boolean)
      .map((d) => `\n    ${String(d.reason ?? "").trim()}${d.detail ? `\n    ${String(d.detail).trim().split("\n").slice(-8).join("\n    ")}` : ""}`)
      .join("");
    if (want.score !== row.score || want.band !== row.band) {
      // Carry the case's own words into the parity line: "got null/null" alone is
      // the report refusing to say what happened, which is how three rows cost a
      // round trip each.
      const said = row.note && row.note !== `${row.score}/${row.band}` ? ` | ${row.note}` : "";
      parity.push(`${row.case}: golden ${want.score}/${want.band}, got ${row.score}/${row.band}${said}${why}`);
    } else if (JSON.stringify(want.failedGates) !== JSON.stringify(row.failedGates)) {
      parity.push(`${row.case}: golden gates [${want.failedGates}], got [${row.failedGates}]${why}`);
    }
  }
  problems.push(...parity.map((p) => `parity: ${p}`));
}

if (record) {
  // Recording learns what THIS run's cases do now. It has no opinion about the cases it did
  // not run, so it must not have the power to delete them: `--record --only one-case` used to
  // replace the whole file with that one row, which turns "record the case I just declared"
  // into "silently discard sixty others". Merging is the only behaviour, not a flag, because a
  // destructive default with a safety flag beside it is still the path someone takes after
  // reading the usage line and not the help.
  const prior = existsSync(goldenPath) ? JSON.parse(readFileSync(goldenPath, "utf-8")) : { cases: {} };
  const before = prior.cases ?? {};
  const after = { ...before };
  const added = [];
  const changed = [];
  let unchanged = 0;
  for (const row of rows) {
    const next = { score: row.score, band: row.band, failedGates: row.failedGates };
    const prev = before[row.case];
    if (!prev) added.push(row.case);
    else if (prev.score !== next.score || prev.band !== next.band || JSON.stringify(prev.failedGates ?? []) !== JSON.stringify(next.failedGates ?? [])) {
      changed.push(`${row.case}: ${prev.score}/${prev.band} [${(prev.failedGates ?? []).join(",")}] -> ${next.score}/${next.band} [${(next.failedGates ?? []).join(",")}]`);
    } else unchanged++;
    after[row.case] = next;
  }
  // A run that moved nothing writes nothing, so an unchanged golden does not pick up a new
  // timestamp every time someone checks it.
  if (added.length || changed.length) {
    // Never in place: a golden interrupted mid-write is a shorter golden, and a shorter
    // golden is believed. See atomic.mjs.
    writeFileAtomic(goldenPath, JSON.stringify({
      engine: manifest.engine_reference,
      recorded_at: new Date().toISOString(),
      note: "Recorded from the reference engine. A candidate engine must reproduce every value.",
      cases: after,
    }, null, 2) + "\n");
  }
  console.log("");
  console.log(`golden ${goldenPath}: ${Object.keys(after).length} entries · ${added.length} added · ${changed.length} changed · ${unchanged} unchanged${added.length || changed.length ? "" : " (file not rewritten)"}`);
  for (const a of added) console.log(`  added   ${a}`);
  for (const c of changed) console.log(`  changed ${c}`);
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
  // Where the wall clock goes, printed where the log can be read.
  //
  // The step is silent until its table appears, so a job that takes eight minutes looks
  // like a job doing nothing for eight minutes, and the difference between case time and
  // wall time is the only way to tell per-case startup from per-case work. This prints both
  // and the ten slowest cases, so the next decision is taken on the runner's numbers rather
  // than on a local run against a host with different toolchains.
  //
  // Two forms, because one subtraction cannot answer both questions. Serially, wall minus
  // case time is the per-case startup and teardown no case's own clock covers, and it is
  // what says whether the cost is setup or work. Under a pool the same subtraction is
  // meaningless: every lane counts its own seconds, so the sum exceeds the wall clock and
  // the difference comes out negative (-1217.8s on the first pooled run). A line that is
  // only true serially must not print as though it were true always, and the serial form
  // stays exactly as it was, because it is the form a year's worth of readings will be
  // compared against.
  const caseMs = rows.reduce((a, r) => a + (r.ms ?? 0), 0);
  const wallMs = Date.now() - scriptStart;
  const busy = (caseMs / 1000).toFixed(1);
  const wall = (wallMs / 1000).toFixed(1);
  console.log("");
  if (JOBS === 1) {
    console.log(`${rows.length} cases · case time ${busy}s · wall ${wall}s · unattributed ${((wallMs - caseMs) / 1000).toFixed(1)}s`);
  } else {
    console.log(`${rows.length} cases · busy ${busy}s · wall ${wall}s · pool ${JOBS} per half, both halves at once · queue not measurable with a pool`);
  }
  for (const r of [...rows].sort((a, b) => (b.ms ?? 0) - (a.ms ?? 0)).slice(0, 10)) {
    console.log(`  slow ${String(r.ms ?? 0).padStart(6)}ms  ${r.case}`);
  }
  console.log("");
  if (problems.length) {
    for (const p of problems) console.log(`PROBLEM ${p}`);
    console.log(`\n${problems.length} problem(s)`);
  } else {
    console.log(record
      ? `recorded into ${goldenPath} - the merge line above says what moved`
      : existsSync(goldenPath)
        ? "every guard's cases behave, and every result matches the golden"
        : "every guard's cases behave (no golden recorded yet: run with --record)");
  }
}

process.exitCode = problems.length ? 1 : 0;

// Leave on purpose, after stdout is flushed.
//
// The engine this harness imports opens handles it does not close - a cache
// sweep, a retry timer - and Node will not exit while one is alive. In a
// terminal that is invisible; in CI it means the job prints its table, prints
// its problem, and then sits until the job timeout, so a real failure reads as
// an infrastructure hang. Flushing first keeps a piped `--json` run intact.
process.stdout.write("", () => process.exit(process.exitCode ?? 0));
