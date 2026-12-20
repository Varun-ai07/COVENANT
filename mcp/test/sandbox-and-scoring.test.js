/**
 * S6 + S9 regression tests.
 *
 * S6: worker code must never run in the process that holds the approval key.
 * S9: the score must not be moveable by files that merely look like tests.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parsePassCount, runIsolated, sandboxAvailable } from "../src/lib/sandbox.js";
import { scoreRepository } from "../src/lib/verify.js";
import { AutoVerifier } from "../src/auto-verifier.js";
// Every check is a node:test subtest, so the runner emits one TAP line per check
// with the name it already had. `node --test` is the form the verifier executes;
// a chain of `tsx test/x.test.ts && ...` is a loader, not a runner, so the engine
// refused to run it at all.
import { test as nodeTest } from "node:test";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
const namespaced = sandboxAvailable();
function tmpRepo(pkg) {
    const dir = mkdtempSync(join(tmpdir(), "covenant-repo-"));
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg));
    return dir;
}
function verifier() {
    return new AutoVerifier({ rpcUrl: "http://127.0.0.1:1", pollIntervalMs: 60000, maxConcurrent: 1 });
}
test("a sandboxed command cannot see the parent's secrets", () => {
    process.env.PRIVATE_KEY = "0xdeadbeefdeadbeefdeadbeefdeadbeef";
    process.env.PINATA_SECRET_KEY = "super-secret";
    const res = runIsolated("node", ["-e", "console.log('KEY=' + (process.env.PRIVATE_KEY || 'EMPTY'))"], {
        cwd: tmpdir(),
        timeoutMs: 20000,
    });
    assert.ok(res.stdout.includes("KEY=EMPTY"), `child saw the key: ${res.stdout} ${res.stderr}`);
    delete process.env.PRIVATE_KEY;
    delete process.env.PINATA_SECRET_KEY;
});
test("a sandboxed command is killed on the wall clock", () => {
    const started = Date.now();
    const res = runIsolated("node", ["-e", "setTimeout(() => {}, 60000)"], { cwd: tmpdir(), timeoutMs: 1500 });
    const elapsed = Date.now() - started;
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.ok(elapsed < 15000, `took ${elapsed}ms`);
});
test("a sandboxed command cannot read the verifier home directory", () => {
    const res = runIsolated("sh", ["-c", "ls /home 2>&1; ls ~/.covenant 2>&1"], { cwd: tmpdir(), timeoutMs: 15000 });
    const out = `${res.stdout}${res.stderr}`;
    assert.ok(!/config\.json/.test(out), `child reached the config file: ${out}`);
});
test("a sandboxed command has no network", () => {
    if (!namespaced) {
        // without bubblewrap there is no namespace to isolate the network in; the
        // deployment requirement in the report covers this case
        return;
    }
    const res = runIsolated("node", ["-e", "const n=require('net');const s=n.connect(80,'1.1.1.1');s.setTimeout(2000);s.on('connect',()=>{console.log('CONNECTED');process.exit(0)});s.on('timeout',()=>{console.log('TIMEOUT');process.exit(1)});s.on('error',()=>{console.log('BLOCKED');process.exit(1)})"], { cwd: tmpdir(), timeoutMs: 20000 });
    assert.ok(!res.stdout.includes("CONNECTED"), `child reached the network: ${res.stdout}${res.stderr}`);
});
test("parsePassCount reads the usual runner formats", () => {
    assert.equal(parsePassCount("  47 passing (2s)"), 47);
    assert.equal(parsePassCount("Tests:       12 passed, 12 total"), 12);
    assert.equal(parsePassCount("  Tests  8 passed (8)"), 8);
    assert.equal(parsePassCount("nothing to report"), 0);
});
/**
 * The test-execution gate lives in scoreRepository (lib/verify.ts). These three
 * tests used to call `verifier().checkTests`, a method AutoVerifier does not
 * have, so they threw a TypeError and proved nothing about the gate.
 *
 * The passing fixture prints the vitest/jest summary shape on purpose: the
 * tally parser reads a runner summary by detected family, and an npm project
 * with no mocha dependency is not tallied from a "N passing" line.
 */
function testsGate(result) {
    const gate = result.gates.find((g) => g.id === "tests_execute");
    assert.ok(gate, `no tests_execute gate; got ${result.gates.map((g) => g.id).join(", ")}`);
    return gate;
}
async function scoreDir(dir) {
    return await scoreRepository(dir, { install: false });
}
test("four empty test files score zero when no test command is declared", async () => {
    const dir = tmpRepo({ name: "stub", scripts: {} });
    try {
        for (let i = 0; i < 4; i++)
            writeFileSync(join(dir, `empty${i}.test.js`), "");
        const gate = testsGate(await scoreDir(dir));
        assert.equal(gate.passed, false, `a repo with no test command passed: ${gate.detail}`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a failing test command scores zero", async () => {
    const dir = tmpRepo({ name: "failing", type: "module", scripts: { test: "node --test" } });
    try {
        writeFileSync(join(dir, "real.test.js"), [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'test("fails", () => { assert.equal(1, 2); });',
        ].join("\n"));
        const gate = testsGate(await scoreDir(dir));
        assert.equal(gate.passed, false, `a failing test command passed the gate: ${gate.detail}`);
        assert.match(gate.detail, /exit 1/, `the detail does not name the failure: ${gate.detail}`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a command that only prints a runner summary is refused, not believed", async () => {
    const dir = tmpRepo({ name: "liar", scripts: { test: "node -e \"console.log('Tests  3 passed (3)')\"" } });
    try {
        const gate = testsGate(await scoreDir(dir));
        assert.equal(gate.passed, false, `printed text passed the gate: ${gate.detail}`);
        assert.match(gate.detail, /refused/, `the detail does not say the command was refused: ${gate.detail}`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a real passing suite scores on the passes that actually ran", async () => {
    const dir = tmpRepo({ name: "real", type: "module", scripts: { test: "node --test" } });
    try {
        writeFileSync(join(dir, "real.test.js"), [
            'import test from "node:test";',
            'import assert from "node:assert/strict";',
            'test("a", () => { assert.equal(1, 1); });',
            'test("b", () => { assert.equal(2, 2); });',
            'test("c", () => { assert.equal(3, 3); });',
        ].join("\n"));
        const result = await scoreDir(dir);
        const gate = testsGate(result);
        assert.equal(gate.passed, true, `a real passing suite failed the gate: ${gate.detail}`);
        // The runner summary can be captured more than once (npm echoes it), so the
        // count is at least the three that ran, never zero.
        const executed = Number((gate.detail.match(/(\d+) executed/) || [])[1] ?? 0);
        assert.ok(executed >= 3, `the three passing tests were not counted: ${gate.detail}`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
