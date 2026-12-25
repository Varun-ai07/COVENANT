/**
 * The scored path, not the table.
 *
 * The 936-row differential table calls `callableNames` and `callableScan` directly,
 * and that is how it read 0 while two real defects were live: a scored run passes a
 * line through the leading-word check, the statement tables and the control-flow
 * check first, and the table never does. These two trees are the scored-path
 * counterpart. Each one is a small JavaScript module whose method name is a word
 * one engine used to treat as a modifier or a keyword - `static (t) {` and
 * `async function (int x) {` - and the assertion is on the numbers a scored run
 * reports, with the direct reads pinned beside them.
 *
 * A table reading 0 is not evidence that the scored path is right. That is the
 * whole reason this file exists.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { callableNames, callableScan, scoreRepository } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
function tree(dir, files) {
    for (const [rel, content] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
    }
}
function guardTree(dir, method) {
    tree(dir, {
        "src/guard.js": `export class Guard {\n  ${method} {\n    return t + 1;\n  }\n\n  size (t) {\n    return t * 2;\n  }\n}\n`,
        "test/guard.test.js": `import assert from "node:assert/strict";\nimport { Guard } from "../src/guard.js";\n\nassert.equal(new Guard().size(2), 4);\n`,
        "package.json": `{ "name": "guard", "version": "1.0.0", "type": "module", "scripts": { "test": "node test/guard.test.js" } }\n`,
        "README.md": "# guard\n\nA small module.\n",
    });
}
async function scored(dir) {
    const report = await scoreRepository(dir);
    const gates = report.gates ?? report.checks ?? [];
    const code = gates.find((g) => g.id === "code_substance");
    const surface = gates.find((g) => g.id === "test_substance");
    return { code: String(code?.detail ?? ""), surface: String(surface?.detail ?? "") };
}
const CASES = [
    { method: "static (t) {", name: "static" },
    { method: "async function (int x) {", name: "function" },
];
for (const { method, name } of CASES) {
    test(`a scored tree whose method is named ${name} reads the same numbers in both engines`, async () => {
        const dir = mkdtempSync(join(tmpdir(), "covenant-scored-tree-"));
        try {
            guardTree(dir, method);
            const { code, surface } = await scored(dir);
            // The numbers the Rust binary reports for the same tree, byte for byte:
            // 4 logic lines, 1 of 1 public callables named by the suite.
            assert.match(code, /^4 logic lines inside functions and methods \(8 source lines across 1 files\)/);
            assert.match(surface, /1 of 1 public callables named by the suite/);
            const source = `export class Guard {\n  ${method}\n    return t + 1;\n  }\n\n  size (t) {\n    return t * 2;\n  }\n}\n`;
            assert.deepEqual(callableNames(source, "src/guard.js"), [name, "size"]);
            assert.deepEqual(callableScan(source, "src/guard.js").starts, [1, 5]);
            assert.equal(callableScan(source, "src/guard.js").count, 4);
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
}
test("a typed name that is not a name is refused, which is not the same line as the bare method", () => {
    // `int function (int x) {` puts `function` in the identifier position, where the
    // reserved table refuses it; `async function (int x) {` puts it in the method
    // position, where a JavaScript property name may be any IdentifierName.
    assert.deepEqual(callableNames("int function (int x) {\n}", "src/guard.js"), []);
    assert.deepEqual(callableScan("int function (int x) {\n}", "src/guard.js").starts, []);
    assert.deepEqual(callableNames("async function (int x) {\n}", "src/guard.js"), ["function"]);
});
