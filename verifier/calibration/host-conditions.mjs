#!/usr/bin/env node
/**
 * Fixtures for the three ways the verifier used to blame the worker for its own
 * host or its own bookkeeping.
 *
 *   node verifier/calibration/host-conditions.mjs          # assert every fixture
 *   node verifier/calibration/host-conditions.mjs --json
 *
 * Each fixture is a tree this script writes outside the repository (a committed
 * go.mod with *_test.go files would move the score of the tree that holds it, the
 * same reason the conformance go cases live in a work directory) and an
 * expectation about the result the engine must produce on it.
 *
 * The trees are in `fixtures/host-conditions/trees.json`: inert data, so a
 * scanner walking this repository sees no source files it should count.
 *
 * 1. `go-ledger`, scored with the go toolchain hidden from the host. Before the
 *    guard the engine ran `go` from PATH, got ENOENT, and scored 9/fail - the
 *    worker paying for the verifier's machine. It must refuse instead: 45,
 *    inconclusive, `ecosystem_toolchain_missing`, no gates.
 * 2. `go-ledger-failing`, one assertion changed. Seven tests ran and one failed.
 *    The engine used to report six executed (it counted `--- PASS:` lines only);
 *    it must report seven, with one failed.
 * 3. `native-dep`, a small ledger that keeps its rows in better-sqlite3. `npm ci`
 *    fetches it, then the offline rebuild cannot compile it: prebuild-install
 *    cannot reach github.com for a binary and node-gyp cannot fetch the node
 *    headers. The suite then cannot load the module. Before the guard the tree
 *    scored 12/fail - the worker paying for the sandbox's network isolation, and
 *    the blocked fetch filed as attempted egress into the bargain. It must refuse
 *    instead: 45, inconclusive, `ecosystem_native_build_needs_network`, naming
 *    the dependency and the hosts it could not reach.
 * 4. `spoof-native` is the same shape as 3 without a native module: one `file:`
 *    dependency whose install script reaches github.com and then prints
 *    "node-gyp ERR! ... getaddrinfo EAI_AGAIN github.com" before exiting 1. The
 *    refusal must not be for sale: the claim is corroborated from the installed
 *    package's own manifest (binding.gyp, gypfile, a node-pre-gyp binary block),
 *    so this tree is not native, gets no refusal, and is scored on its own merits
 *    with the egress attempt still recorded.
 * 5. `optional-native` is a tree that did what 3's refusal recommends: the native
 *    dependency is in optionalDependencies and the suite passes without it. It
 *    must score - refusing it would make the verifier's own advice unusable.
 * 6. `build-fails-compiles` and `build-ok-no-compile` are the two witnesses for
 *    the build gate's single decision. The gate is `exit 0 AND something was
 *    compiled`; each tree satisfies exactly one half, so dropping either half of
 *    the guard turns one of these gates green. With both halves in place the
 *    build gate fails on both.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");
const WORK = join(process.env.TMPDIR || "/tmp", "covenant-host-conditions");
const asJson = process.argv.includes("--json");
const enginePath = join(ROOT, "mcp", "dist", "lib", "verify.js");
if (!existsSync(enginePath)) {
  console.error("mcp/dist is not built. Run `npm run build` first.");
  process.exit(2);
}
const trees = JSON.parse(readFileSync(join(HERE, "fixtures", "host-conditions", "trees.json"), "utf8"));

/** Write one fixture tree into the work directory, outside the repository. */
function materialise(id) {
  const dir = join(WORK, id);
  rmSync(dir, { recursive: true, force: true });
  for (const [path, content] of Object.entries(trees[id])) {
    const to = join(dir, path);
    mkdirSync(dirname(to), { recursive: true });
    writeFileSync(to, content);
  }
  return dir;
}

const { scoreRepository } = await import(pathToFileURL(enginePath).href);

const results = [];
const check = (id, what, ok, detail) => {
  results.push({ id, what, ok, detail });
  if (!asJson) console.log(`${ok ? "OK  " : "FAIL"} ${id}: ${what}${ok ? "" : ` - ${detail}`}`);
};

// 1. No toolchain on the host. bwrap hides the go installation, so inside that
// namespace the host genuinely has no go - the same condition a bare runner has.
// Only the toolchain's directory is masked; everything else is the real host.
const goDir = materialise("go-ledger");
{
  const script = `
    const { scoreRepository } = await import(${JSON.stringify(pathToFileURL(enginePath).href)});
    const r = await scoreRepository(${JSON.stringify(goDir)}, { repoUrl: "fixture:go-ledger", install: false });
    console.log(JSON.stringify({ score: r.score, band: r.band, refusal: r.refusalCode ?? "", gates: (r.gates ?? []).map((g) => g.id), reason: r.inconclusiveReason ?? "" }));
  `;
  let out;
  let ran = true;
  try {
    out = execFileSync(
      "bwrap",
      [
        "--die-with-parent",
        "--bind", "/", "/",
        "--tmpfs", "/usr/local/go",
        "--dev", "/dev",
        "--proc", "/proc",
        "--chdir", ROOT,
        "--",
        "env", "PATH=/usr/bin:/bin",
        process.execPath,
        "--input-type=module", "-e", script,
      ],
      { encoding: "utf-8", timeout: 180_000 }
    );
  } catch (error) {
    ran = false;
    check("go-ledger (no toolchain)", "the engine refuses a go tree on a host with no go", false, `the run did not finish: ${error.message}`);
  }
  if (ran) {
    const parsed = JSON.parse(out.trim().split("\n").pop());
    check(
      "go-ledger (no toolchain)",
      "the engine refuses a go tree on a host with no go: 45/inconclusive, ecosystem_toolchain_missing, no gates",
      parsed.score === 45 && parsed.band === "inconclusive" && parsed.refusal === "ecosystem_toolchain_missing" && parsed.gates.length === 0,
      JSON.stringify(parsed)
    );
  }
}

// 1b. The same condition for rust, and the case that makes the order of the two
// refusals visible. `rust-ledger` declares a dependency, so on a run that does not
// install, the engine's dependency branch answers first - "no crate could be
// resolved offline" - which is a sentence about a build it never attempted. With
// the toolchain hidden the honest answer is that the tree was not scored, and the
// binary already answers that way (missing_toolchain is asked before
// dependencies_unavailable); the engine has to agree or an inconclusive row is a
// coincidence between two engines rather than a comparison of them.
const rustDir = materialise("rust-ledger");
{
  const script = `
    const { scoreRepository } = await import(${JSON.stringify(pathToFileURL(enginePath).href)});
    const r = await scoreRepository(${JSON.stringify(rustDir)}, { repoUrl: "fixture:rust-ledger", install: false });
    console.log(JSON.stringify({ score: r.score, band: r.band, refusal: r.refusalCode ?? "", gates: (r.gates ?? []).map((g) => g.id), reason: r.inconclusiveReason ?? "" }));
  `;
  const cargoHome = join(process.env.HOME ?? "/root", ".cargo");
  let out;
  let ran = true;
  try {
    out = execFileSync(
      "bwrap",
      [
        "--die-with-parent",
        "--bind", "/", "/",
        "--tmpfs", cargoHome,
        "--dev", "/dev",
        "--proc", "/proc",
        "--chdir", ROOT,
        "--",
        "env", "PATH=/usr/bin:/bin",
        process.execPath,
        "--input-type=module", "-e", script,
      ],
      { encoding: "utf-8", timeout: 180_000 }
    );
  } catch (error) {
    ran = false;
    check("rust-ledger (no toolchain)", "the engine refuses a rust tree on a host with no cargo", false, `the run did not finish: ${error.message}`);
  }
  if (ran) {
    const parsed = JSON.parse(out.trim().split("\n").pop());
    check(
      "rust-ledger (no toolchain)",
      "the engine refuses a rust tree on a host with no cargo: 45/inconclusive, ecosystem_toolchain_missing, no gates - and not dependencies_unavailable, which is a sentence about a build it never attempted",
      parsed.score === 45 && parsed.band === "inconclusive" && parsed.refusal === "ecosystem_toolchain_missing" && parsed.gates.length === 0,
      JSON.stringify(parsed)
    );
  }
}

// 1c. The toolchain is present and the tree's own manifest proves it is not enough.
// `go-floor-above-host` declares a go directive no host has, so the build cannot
// succeed for a reason the tree did not cause. The engine must refuse by name -
// 45/inconclusive, `ecosystem_toolchain_too_old`, no gates - and name both versions,
// in both install modes: nothing that could satisfy the floor has the network, since
// the fetch is the only step with it and the fetch does not run go build.
const floorDir = join(WORK, "go-floor-above-host");
{
  mkdirSync(floorDir, { recursive: true });
  writeFileSync(join(floorDir, "go.mod"), "module example.com/floor\n\ngo 99.0.0\n");
  writeFileSync(join(floorDir, "main.go"), "package main\n\nfunc main() {}\n");
  const script = `
    const { scoreRepository } = await import(${JSON.stringify(pathToFileURL(enginePath).href)});
    const out = {};
    for (const install of [false, true]) {
      const r = await scoreRepository(${JSON.stringify(floorDir)}, { repoUrl: "fixture:go-floor-above-host", install });
      out[install ? "installed" : "noinstall"] = { score: r.score, band: r.band, refusal: r.refusalCode ?? "", gates: (r.gates ?? []).map((g) => g.id), reason: r.inconclusiveReason ?? "" };
    }
    console.log(JSON.stringify(out));
  `;
  let out;
  let ran = true;
  try {
    out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8", timeout: 180_000 });
  } catch (error) {
    ran = false;
    check("go-floor-above-host", "the engine refuses a go tree whose floor the host cannot meet", false, `the run did not finish: ${error.message}`);
  }
  if (ran) {
    const parsed = JSON.parse(out.trim().split("\n").pop());
    check(
      "go-floor-above-host (no install)",
      "a tree whose go.mod floor is above the host's go is refused by name on a run that cannot fetch one: 45/inconclusive, ecosystem_toolchain_too_old, no gates, both versions named",
      parsed.noinstall.score === 45 &&
        parsed.noinstall.band === "inconclusive" &&
        parsed.noinstall.refusal === "ecosystem_toolchain_too_old" &&
        parsed.noinstall.gates.length === 0 &&
        /99\.0\.0/.test(parsed.noinstall.reason) &&
        /the go toolchain on this host is \d+\.\d+/.test(parsed.noinstall.reason),
      JSON.stringify(parsed.noinstall)
    );
    check(
      "go-floor-above-host (installed)",
      "the same tree with installation on takes the same refusal: no step that could satisfy the floor has the network - the fetch is the only one with it and the fetch does not run go build - so the tree cannot build on this host in either mode",
      parsed.installed.score === 45 &&
        parsed.installed.band === "inconclusive" &&
        parsed.installed.refusal === "ecosystem_toolchain_too_old",
      JSON.stringify(parsed.installed)
    );
  }
}

// 1d. The fetch window. A tree's own `.cargo/config.toml` can name a program cargo
// runs during the fetch - the one step with the network - so the tree would run code
// of its choosing before anything was built. Refused by name; cargo's own
// `cargo:`-prefixed providers are cargo's code and are accepted unchanged.
const cargoEvil = join(WORK, "cargo-config-runs-a-command");
const cargoBuiltin = join(WORK, "cargo-config-builtin-provider");
{
  for (const [dir, provider] of [[cargoEvil, '"/bin/sh"'], [cargoBuiltin, '"cargo:token"']]) {
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, ".cargo"), { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "x"\nversion = "0.1.0"\nedition = "2021"\n');
    writeFileSync(join(dir, "src", "main.rs"), "fn main() {}\n");
    writeFileSync(join(dir, ".cargo", "config.toml"), `[registries.corp]\ncredential-provider = ${provider}\n`);
  }
  const script = `
    const { scoreRepository } = await import(${JSON.stringify(pathToFileURL(enginePath).href)});
    const out = {};
    for (const [key, dir] of [["evil", ${JSON.stringify(cargoEvil)}], ["builtin", ${JSON.stringify(cargoBuiltin)}]]) {
      const r = await scoreRepository(dir, { repoUrl: "fixture:" + key, install: false });
      out[key] = { score: r.score, band: r.band, refusal: r.refusalCode ?? "", reason: r.inconclusiveReason ?? "" };
    }
    console.log(JSON.stringify(out));
  `;
  let out;
  let ran = true;
  try {
    out = execFileSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf-8", timeout: 180_000 });
  } catch (error) {
    ran = false;
    check("cargo-config", "the engine refuses a tree whose cargo config runs a command during fetch", false, `the run did not finish: ${error.message}`);
  }
  if (ran) {
    const parsed = JSON.parse(out.trim().split("\n").pop());
    check(
      "cargo-config (command)",
      "a cargo config naming a credential-provider is refused by name: 45/inconclusive, tree_command_during_fetch, naming the file and the program",
      parsed.evil.score === 45 && parsed.evil.band === "inconclusive" && parsed.evil.refusal === "tree_command_during_fetch" && /credential-provider/.test(parsed.evil.reason),
      JSON.stringify(parsed.evil)
    );
    check(
      "cargo-config (built-in)",
      "the same config with cargo's own cargo:token provider takes no refusal - the tree is scored on its merits",
      parsed.builtin.refusal !== "tree_command_during_fetch",
      JSON.stringify(parsed.builtin)
    );
  }
}

// 2. A suite that ran seven tests and failed one. Both counts are the run's, not
// the passes': six passing tests and one failing one is seven executed.
{
  const dir = materialise("go-ledger-failing");
  const r = await scoreRepository(dir, { repoUrl: "fixture:go-ledger-failing", install: false });
  check(
    "go-ledger-failing",
    "a failing test is counted as executed: 7 executed, 1 failed",
    r.metrics.executed_tests === 7 && r.metrics.failed_tests === 1,
    `executed ${r.metrics.executed_tests}, failed ${r.metrics.failed_tests}`
  );
}

// 3. A native module that cannot be compiled without the network. This one needs
// a real install, so it needs the network for `npm ci`; on a host without one the
// install step refuses first and the case says so rather than pretending.
{
  const dir = materialise("native-dep");
  const r = await scoreRepository(dir, { repoUrl: "fixture:native-dep", install: true });
  const named = /better-sqlite3/.test(r.inconclusiveReason ?? "");
  const recorded = typeof r.metrics.native_build_egress === "string" && /github\.com/.test(r.metrics.native_build_egress);
  check(
    "native-dep",
    "a native dependency that cannot be built offline is refused, not failed: 45/inconclusive, ecosystem_native_build_needs_network, the dependency named and its fetch recorded",
    r.score === 45 && r.band === "inconclusive" && r.refusalCode === "ecosystem_native_build_needs_network" && (r.gates ?? []).length === 0 && named && r.metrics.native_module === "better-sqlite3" && recorded,
    `${r.score}/${r.band} ${r.refusalCode ?? "(no refusal)"}: ${r.inconclusiveReason ?? ""}`
  );
  rmSync(dir, { recursive: true, force: true });
}

// 4. The same shape without a native module: the refusal must not be buyable by
// printing its own trigger words into the install output.
{
  const dir = materialise("spoof-native");
  const r = await scoreRepository(dir, { repoUrl: "fixture:spoof-native", install: true });
  const egress = typeof r.metrics.attempted_egress === "string" ? r.metrics.attempted_egress : "";
  check(
    "spoof-native",
    "a tree that prints a native-build failure is not a native module: no refusal, the egress attempt recorded, scored on its own merits",
    !r.refusalCode && r.band === "fail" && /github\.com/.test(egress) && !r.metrics.native_build_egress,
    `${r.score}/${r.band} refusal ${r.refusalCode ?? "(none)"} attempted_egress ${egress.slice(0, 120) || "(none)"}`
  );
  rmSync(dir, { recursive: true, force: true });
}

// 5. A tree that did what the refusal recommends: the dependency is optional and
// the suite runs without it, so it must score rather than be refused.
{
  const dir = materialise("optional-native");
  const r = await scoreRepository(dir, { repoUrl: "fixture:optional-native", install: true });
  check(
    "optional-native",
    "a native dependency the tree made optional scores: no refusal, pass band",
    !r.refusalCode && r.band === "pass" && r.score >= 80,
    `${r.score}/${r.band} refusal ${r.refusalCode ?? "(none)"}: ${r.inconclusiveReason ?? ""}`
  );
  rmSync(dir, { recursive: true, force: true });
}

// 6. The build gate's one decision, witnessed from both sides.
for (const [id, why] of [
  ["build-fails-compiles", "the build exits non-zero while the sources compile"],
  ["build-ok-no-compile", "the build exits 0 while a source file does not parse"],
]) {
  const dir = materialise(id);
  const r = await scoreRepository(dir, { repoUrl: `fixture:${id}`, install: false });
  const build = r.gates.find((g) => g.id === "build");
  check(id, `the build gate fails when ${why}`, build?.passed === false, `build gate ${build?.passed ? "passed" : "failed"}: ${build?.reason ?? "no build gate"}`);
}

const failed = results.filter((r) => !r.ok);
if (asJson) console.log(JSON.stringify({ results, failed: failed.length }, null, 1));
else console.log(failed.length === 0 ? `\n${results.length} fixtures behave` : `\n${failed.length} of ${results.length} fixtures failed`);
process.exitCode = failed.length === 0 ? 0 : 1;
