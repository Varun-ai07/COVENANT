/**
 * The tree gate answers for the commit, not for the directory.
 *
 * The gate refuses a deliverable that commits node_modules, dist, build, a
 * virtualenv. It read the directory, which was sound only until the verifier
 * built in it: after `npm run build`, a dist the verifier produced looks exactly
 * like one the worker committed, so every Node deliverable with a build step
 * came back inconclusive at 45 for shipping dist it never shipped.
 *
 * The fix reads the commit instead (`git ls-tree -r <commit>:<path>`), in the
 * clone, before anything is built. These tests are the three cases that matter:
 * a commit that ships dist, a commit that does not but builds to it, and a
 * commit that ships node_modules.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { committedPathsAt, scoreRepository } from "../src/lib/verify.js";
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
function repoWith(files) {
    const dir = mkdtempSync(join(tmpdir(), "covenant-tree-"));
    const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf-8", stdio: "pipe" }).trim();
    git("init", "--quiet");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "test");
    git("config", "commit.gpgsign", "false");
    for (const [rel, body] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(join(full, ".."), { recursive: true });
        writeFileSync(full, body);
    }
    git("add", "-A");
    git("commit", "--quiet", "-m", "fixture");
    return { dir, commit: git("rev-parse", "HEAD") };
}
const treeGate = (result) => result.gates.find((g) => g.id === "tree");
test("a commit that ships dist fails the tree gate", async () => {
    const { dir, commit } = repoWith({
        "package.json": JSON.stringify({ name: "x", version: "1.0.0" }),
        "index.js": "module.exports = 1;\n",
        "dist/bundle.js": "module.exports = 2;\n",
    });
    try {
        const committedFiles = committedPathsAt(dir, commit);
        const result = await scoreRepository(dir, { commit, install: false, committedFiles });
        const gate = treeGate(result);
        assert.ok(gate, "the tree gate should run");
        assert.equal(gate.passed, false, "a committed dist must fail the gate");
        assert.match(gate.detail ?? "", /dist/);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a commit that does not ship dist but builds to it passes the tree gate", async () => {
    const { dir, commit } = repoWith({
        "package.json": JSON.stringify({ name: "x", version: "1.0.0" }),
        "index.js": "module.exports = 1;\n",
    });
    try {
        // Exactly what the verifier's own build does: dist exists on disk and was
        // never committed. The gate must not read this directory.
        mkdirSync(join(dir, "dist"), { recursive: true });
        writeFileSync(join(dir, "dist", "bundle.js"), "module.exports = 3;\n");
        const committedFiles = committedPathsAt(dir, commit);
        const result = await scoreRepository(dir, { commit, install: false, committedFiles });
        const gate = treeGate(result);
        if (gate)
            assert.equal(gate.passed, true, `a generated dist must not fail the gate: ${gate.detail}`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a commit that ships node_modules fails the tree gate", async () => {
    const { dir, commit } = repoWith({
        "package.json": JSON.stringify({ name: "x", version: "1.0.0" }),
        "index.js": "module.exports = 1;\n",
        "node_modules/left-pad/index.js": "module.exports = 'pad';\n",
    });
    try {
        const committedFiles = committedPathsAt(dir, commit);
        const result = await scoreRepository(dir, { commit, install: false, committedFiles });
        const gate = treeGate(result);
        assert.ok(gate, "the tree gate should run");
        assert.equal(gate.passed, false, "a committed node_modules must fail the gate");
        assert.match(gate.detail ?? "", /node_modules/);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("the committed paths are read relative to the attested subtree", () => {
    const { dir, commit } = repoWith({
        "pkg/package.json": JSON.stringify({ name: "pkg", version: "1.0.0" }),
        "pkg/index.js": "module.exports = 1;\n",
        "other/thing.js": "module.exports = 2;\n",
    });
    try {
        const atPkg = committedPathsAt(dir, commit, "pkg");
        assert.deepEqual(atPkg.sort(), ["index.js", "package.json"]);
        const whole = committedPathsAt(dir, commit);
        assert.ok(whole.includes("pkg/index.js") && whole.includes("other/thing.js"));
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
