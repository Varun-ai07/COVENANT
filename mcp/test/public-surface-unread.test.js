/**
 * A gate that cannot read the language must not report as satisfied.
 *
 * `publicCallables` had branches for py, go, rs and sol and then the ESM/CommonJS
 * shapes, and every other file fell through those shapes and matched nothing. For a
 * C, C++, Java or C# tree the public surface came back 0 of 0, the floor was
 * min(3, 0), and test_substance's public-surface clause passed unconditionally: a
 * gate whose whole job is to ask whether the suite exercises the deliverable
 * answered "yes" about a tree it could not read.
 *
 * Two things are pinned here. The first is the distinction the fix turns on: a
 * language the measure does not read is not the same fact as a recognised language
 * with nothing to call, and a module of exported constants is still a legitimate
 * 0-of-0 pass. The second is the scored tree: forty C functions, a suite that names
 * two of them, and a report that marks the gate as not evaluated while keeping
 * every gate it could judge and its real numbers.
 *
 * The first test fails against the old behaviour: `publicCallables` returned an
 * empty list for `src/calc.c` instead of null.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { publicCallables, scoreRepository, testSubstanceOutcome } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
function tree(dir, files) {
    for (const [rel, content] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
    }
}
test("a language the measure does not read is null, not an empty surface", () => {
    assert.equal(publicCallables("int f0(int x) { return x + 0; }\n", "src/calc.c"), null);
    assert.equal(publicCallables("public int size() { return 1; }\n", "src/Box.java"), null);
    assert.equal(publicCallables("void Foo() { }\n", "src/Box.cs"), null);
    assert.equal(publicCallables("int f() { return 1; }\n", "src/calc.cpp"), null);
});
test("a recognised language with nothing to call is an empty surface, not an unread one", () => {
    assert.deepEqual(publicCallables("export const LIMIT = 3;\nexport const NAME = 'x';\n", "src/consts.js"), []);
    assert.deepEqual(publicCallables("VERSION = '1'\n", "src/consts.py"), []);
});
test("a C tree of forty functions with two named is not reported as passing the surface clause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "covenant-c-surface-"));
    try {
        const functions = [];
        for (let i = 0; i < 40; i += 1)
            functions.push(`int f${i}(int x) { return x + ${i}; }`);
        tree(dir, {
            "README.md": "# calc\n\nForty C functions and a suite that names two of them.\n",
            "src/calc.c": `#include <stddef.h>\n\n${functions.join("\n")}\n`,
            Makefile: ["build:", "\tcc -c -o calc.o src/calc.c", "", "test: build", "\tcc -o calc_test test/calc_test.c calc.o", "\t./calc_test", ""].join("\n"),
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
        const result = await scoreRepository(dir, { repoUrl: "case:c-surface", install: false });
        const gate = result.gates.find((g) => g.id === "test_substance");
        assert.ok(gate, "the report carries a test_substance gate");
        // This tree fails a clause the gate can read - no test file touches the C it
        // is testing - so the gate was evaluated and it failed. It must keep that
        // finding rather than being upgraded to "could not be evaluated"; the tree
        // whose readable clauses all pass is the next test.
        assert.equal(gate.evaluated, undefined, `the gate was read and failed: ${gate.detail}`);
        assert.equal(gate.passed, false, "a gate that failed a clause it could read is not a pass");
        assert.match(gate.detail, /public surface not measured: \.c/);
        assert.ok((result.refusals ?? []).some((r) => r.code === "public_surface_not_measured"), `the run carries the refusal code: ${JSON.stringify(result.refusals)}`);
        assert.equal(result.band, "fail", "it failed a clause that was read, so the band is fail, not inconclusive");
        // Nothing that was judged is thrown away: the build compiled, the suite ran,
        // and the assertions were real.
        for (const id of ["build", "tests_execute", "assertions"]) {
            const judged = result.gates.find((g) => g.id === id);
            assert.equal(judged?.passed, true, `${id} kept its own result: ${judged?.detail}`);
        }
        assert.equal(result.metrics.public_callables, 0);
        assert.equal(result.metrics.public_surface_unread, ".c");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("an unread surface does not upgrade a gate that failed on something it could read", async () => {
    // The defect this pins: marking the whole gate unevaluated because one clause
    // went unread turned "1 of 2 test files contain no code" - a finding the client
    // can act on - into "the gate could not be evaluated". The gate measured that
    // clause; it has to keep counting it. Only a tree whose readable clauses all
    // pass gets the third answer.
    const dir = mkdtempSync(join(tmpdir(), "covenant-c-surface-empty-"));
    try {
        const functions = [];
        for (let i = 0; i < 40; i += 1)
            functions.push(`int f${i}(int x) { return x + ${i}; }`);
        tree(dir, {
            "README.md": "# calc\n\nForty C functions, a suite that names two, and one empty test file.\n",
            "src/calc.c": `#include <stddef.h>\n\n${functions.join("\n")}\n`,
            Makefile: ["build:", "\tcc -c -o calc.o src/calc.c", "", "test: build", "\tcc -o calc_test test/calc_test.c calc.o", "\t./calc_test", ""].join("\n"),
            "test/empty.c": "",
            "test/calc_test.c": [
                "#include <assert.h>",
                "#include <stdio.h>",
                "",
                "extern int f1(int x);",
                "extern int f2(int x);",
                "",
                "static void adds(void) {",
                "  assert(f1(1) == 2);",
                "  assert(f2(1) == 3);",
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
                '  printf("# pass %d\\n", count);',
                '  printf("# fail 0\\n");',
                "  return 0;",
                "}",
                "",
            ].join("\n"),
        });
        const result = await scoreRepository(dir, { repoUrl: "case:c-surface-empty", install: false });
        const gate = result.gates.find((g) => g.id === "test_substance");
        assert.ok(gate, "the report carries a test_substance gate");
        assert.equal(gate.evaluated, undefined, "the gate was read on a clause that failed, so it is not unevaluated");
        assert.equal(gate.passed, false, "a gate that failed a clause it could read is not a pass");
        assert.match(gate.detail, /public surface not measured: \.c/, "the unread language is still named in the detail");
        assert.equal(result.band, "fail", "a tree that failed a readable clause keeps its fail band");
        assert.ok(result.score > 0, "and its partial credit");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("the third answer is one decision, and every row of it is pinned", () => {
    // The rule as a table, because the defect it replaces was a condition that was
    // right for one tree and wrong for three others. surfaceUnmeasured, restOk,
    // publicOk -> evaluated / passed.
    const rows = [
        [false, true, true, undefined, true, "every clause read and passed: a plain pass"],
        [false, true, false, undefined, false, "every clause read, the surface failed: a plain fail"],
        [false, false, true, undefined, false, "a readable clause failed: a plain fail"],
        [false, false, false, undefined, false, "a readable clause and the surface failed: a plain fail"],
        [true, true, true, false, false, "unread surface is the only blocker: the third answer"],
        [true, true, false, undefined, false, "the surface failed on what it could read: decided, so a fail"],
        [true, false, true, undefined, false, "a readable clause failed: a fail, not a shrug"],
        [true, false, false, undefined, false, "readable clauses and the surface failed: a fail"],
    ];
    for (const [unread, restOk, publicOk, evaluated, passed, why] of rows) {
        const got = testSubstanceOutcome(unread, restOk, publicOk);
        assert.equal(got.evaluated, evaluated, `${why} (evaluated)`);
        assert.equal(got.passed, passed, `${why} (passed)`);
        if (got.evaluated === false)
            assert.equal(got.passed, false, "an unevaluated gate is never also a pass");
    }
});
