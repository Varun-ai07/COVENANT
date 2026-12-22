/**
 * The native-dependency refusal must not fire on a dependency the tree made
 * optional, and in a monorepo the declaration is one level down from the root.
 *
 * This is the test that was owed after the refusal broke main: COVENANT's root
 * manifest declares no dependencies at all, mcp/package.json declares
 * better-sqlite3 in optionalDependencies, and a guard that read only the root
 * refused the whole tree for a dependency it had made optional correctly. The
 * behavioural fixtures pin required and optional-at-root; nothing pinned the
 * workspace direction, and the only thing that would have caught it was the
 * repository scoring itself, which is slow and does not say which rule broke.
 *
 * The rule under test, in the shape the code has it: the manifest that answers is
 * npm's named owner directory, then the directory the install ran in, then the
 * tree root, then every manifest up to two levels down - never one inside
 * node_modules. When no manifest claims the module the answer is "unknown", and
 * unknown is scored rather than refused, because a refusal a worker cannot answer
 * is worse than a score it can.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test as nodeTest } from "node:test";
import { dependencyOptionality } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, fn);
/** A tree written from a path -> content map, in a fresh temp directory. */
function tree(files) {
    const dir = mkdtempSync(join(tmpdir(), "covenant-native-guard-"));
    for (const [path, content] of Object.entries(files)) {
        const to = join(dir, path);
        mkdirSync(join(to, ".."), { recursive: true });
        writeFileSync(to, JSON.stringify(content, null, 2));
    }
    return dir;
}
const manifest = (fields) => ({ name: "pkg", version: "1.0.0", ...fields });
test("a dependency declared optional one level down is optional, without the log naming its owner", () => {
    // The workspace case: the root declares nothing, mcp/ declares the dependency
    // optional. No ownerDir and no installCwd, so the only route to the answer is
    // the walk over the tree's manifests. Delete that walk and this test goes red.
    const dir = tree({
        "package.json": manifest({ name: "root", private: true, workspaces: ["mcp"] }),
        "mcp/package.json": manifest({ name: "mcp", optionalDependencies: { "better-sqlite3": "^11.5.0" } }),
    });
    try {
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null), "optional");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a dependency declared required one level down is required", () => {
    const dir = tree({
        "package.json": manifest({ name: "root", private: true, workspaces: ["mcp"] }),
        "mcp/package.json": manifest({ name: "mcp", dependencies: { "better-sqlite3": "^11.5.0" } }),
    });
    try {
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null), "required");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("npm's named owner directory answers first", () => {
    const dir = tree({
        "package.json": manifest({ name: "root", dependencies: { "better-sqlite3": "^11.5.0" } }),
        "mcp/package.json": manifest({ name: "mcp", optionalDependencies: { "better-sqlite3": "^11.5.0" } }),
    });
    try {
        // The root says required; the package npm named says optional. The owner wins,
        // because that is the manifest whose install step failed.
        assert.equal(dependencyOptionality(dir, "better-sqlite3", join(dir, "mcp")), "optional");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("the directory the install ran in answers next", () => {
    const dir = tree({
        "package.json": manifest({ name: "root" }),
        "mcp/package.json": manifest({ name: "mcp", optionalDependencies: { "better-sqlite3": "^11.5.0" } }),
    });
    try {
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null, join(dir, "mcp")), "optional");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("the root manifest answers when the package is declared there", () => {
    const dir = tree({
        "package.json": manifest({ name: "root", optionalDependencies: { "better-sqlite3": "^11.5.0" } }),
    });
    try {
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null), "optional");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a declaration two levels down is still found", () => {
    const dir = tree({
        "package.json": manifest({ name: "root", private: true }),
        "packages/ledger/package.json": manifest({ name: "ledger", optionalDependencies: { "better-sqlite3": "^11.5.0" } }),
    });
    try {
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null), "optional");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("required wins when two workspace manifests disagree", () => {
    const dir = tree({
        "package.json": manifest({ name: "root", private: true }),
        "a/package.json": manifest({ name: "a", optionalDependencies: { "better-sqlite3": "^11.5.0" } }),
        "b/package.json": manifest({ name: "b", dependencies: { "better-sqlite3": "^11.5.0" } }),
    });
    try {
        // One package that needs it settles it: the tree does need it.
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null), "required");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a manifest inside node_modules never answers", () => {
    const dir = tree({
        "package.json": manifest({ name: "root" }),
        // An installed dependency's own manifest naming itself is not the tree's
        // declaration, and reading it would let a package opt the tree out.
        "node_modules/better-sqlite3/package.json": manifest({ name: "better-sqlite3", optionalDependencies: { "better-sqlite3": "^11" } }),
    });
    try {
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null), "unknown");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("no manifest claiming the module is unknown, not required", () => {
    const dir = tree({
        "package.json": manifest({ name: "root", dependencies: { express: "^5.0.0" } }),
    });
    try {
        // Unknown is scored rather than refused: the guard only refuses on an explicit
        // required declaration it can point at.
        assert.equal(dependencyOptionality(dir, "better-sqlite3", null), "unknown");
        assert.equal(dependencyOptionality(dir, "better-sqlite3", join(dir, "does-not-exist")), "unknown");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
