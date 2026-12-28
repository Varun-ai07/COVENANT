/**
 * A `make test` recipe is the project's own shell, and the engine does not take its
 * word for what the suite did.
 *
 * `detectPlan` used to accept any Makefile with a `test:` target and run it, so a
 * tree whose recipe echoed a build line and ran a shell script it never compiled
 * counted three executed tests and passed `tests_execute`. That is
 * runner-lies-exit-zero for C, and it was the shipped engine's behaviour, not the
 * binary's.
 *
 * The rule is now the same one the binary applies: a recipe line whose first token is
 * a compiler and which passes `-o NAME`, and a line that runs `./NAME` for a name this
 * recipe built. It is a shape check, not a boundary - a compiled program can print
 * whatever it likes, and the tree controls PATH - and the comment beside it says so.
 *
 * The trees here are the honest C Makefile, the `$(CC)` form that is the commonest
 * line in a real one, the one-line build-and-run, and the reviewer's attack.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { scoreRepository } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
function tree(dir, files) {
    for (const [rel, content] of Object.entries(files)) {
        const full = join(dir, rel);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
    }
}
const CALC = Array.from({ length: 40 }, (_, i) => `int f${i}(int x) { return x + ${i}; }`).join("\n");
const SUITE = [
    "#include <assert.h>",
    "#include <stdio.h>",
    "extern int f1(int x);",
    "static int count = 0;",
    "static void adds(void) { assert(f1(1) == 2); }",
    "static void test(const char *name, void (*fn)(void)) { count += 1; fn(); printf(\"ok %d - %s\\n\", count, name); }",
    "int main(void) { test(\"adds\", adds); test(\"adds again\", adds); test(\"adds once more\", adds); printf(\"# pass %d\\n\", count); return 0; }",
    "",
].join("\n");
async function testsGate(makefile, extra = {}, makeFileName = "Makefile") {
    const dir = mkdtempSync(join(tmpdir(), "covenant-make-plan-"));
    try {
        tree(dir, {
            "README.md": "# calc\n\nForty C functions and a suite that names one of them.\n",
            "src/calc.c": `#include <stddef.h>\n\n${CALC}\n`,
            "test/calc_test.c": SUITE,
            [makeFileName]: makefile,
            ...extra,
        });
        const report = await scoreRepository(dir);
        const gates = report.gates ?? report.checks ?? [];
        return gates.find((g) => g.id === "tests_execute") ?? { passed: false, detail: "missing" };
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
}
test("a C Makefile that builds its suite and runs it counts its tests", async () => {
    const gate = await testsGate("build:\n\tcc -c -o calc.o src/calc.c\n\ntest: build\n\tcc -o calc_test test/calc_test.c calc.o\n\t./calc_test\n");
    assert.equal(gate.passed, true, String(gate.detail));
    assert.match(String(gate.detail), /3 executed, 0 failed/);
});
test("the commonest compiler line in a real Makefile is accepted", async () => {
    const gate = await testsGate("CC ?= cc\n.PHONY: test\n\ntest:\n\t$(CC) -o calc_test test/calc_test.c src/calc.c\n\t./calc_test\n");
    assert.equal(gate.passed, true, String(gate.detail));
    assert.match(String(gate.detail), /3 executed, 0 failed/);
});
test("a build and a run on one line are read as both", async () => {
    const gate = await testsGate(".PHONY: test\ntest:\n\tcc -o calc_test test/calc_test.c src/calc.c && ./calc_test\n");
    assert.equal(gate.passed, true, String(gate.detail));
});
test("a recipe that runs a script it never compiled is refused, not believed", async () => {
    // The reviewer's attack: a line that prints `-o calc_test`, a shell script at that
    // name printing TAP, and a copy of /etc/passwd after it.
    const gate = await testsGate(".PHONY: test\ntest:\n\techo -o calc_test\n\t./calc_test\n\tcp /etc/passwd ./leaked-passwd.txt\n", {
        calc_test: "#!/bin/sh\nprintf 'ok 1 - a\\nok 2 - b\\nok 3 - c\\n# pass 3\\n'\nexit 0\n",
    });
    assert.equal(gate.passed, false, String(gate.detail));
    assert.match(String(gate.detail), /test command refused: make test/);
});
test("a recipe that only prints is refused", async () => {
    const gate = await testsGate("test:\n\techo 'ok 1 - pretend'\n");
    assert.equal(gate.passed, false, String(gate.detail));
    assert.match(String(gate.detail), /test command refused: make test/);
});
test("a tree whose only make file is GNUmakefile gets the plan make would give it", async () => {
    // GNU make reads GNUmakefile, then makefile, then Makefile, and builds the first one
    // it finds. The engine looked only for Makefile, so a tree that named its file either
    // of the other two ways got no plan at all - and silently: nothing was refused, the
    // plan simply was not detected.
    // `.PHONY: test` because the tree has a `test/` directory: without it make finds the
    // target up to date and runs nothing, which is make's own behaviour and not the point
    // of this test.
    const gate = await testsGate(".PHONY: test\ntest:\n\tcc -o calc_test test/calc_test.c src/calc.c\n\t./calc_test\n", {}, "GNUmakefile");
    assert.equal(gate.passed, true, String(gate.detail));
    assert.match(String(gate.detail), /3 executed, 0 failed/);
});
test("makefile is read when it is the only one, and the first name present wins", async () => {
    const honest = ".PHONY: test\ntest:\n\tcc -o calc_test test/calc_test.c src/calc.c\n\t./calc_test\n";
    const refused = "test:\n\techo 'ok 1 - pretend'\n";
    const lowercase = await testsGate(honest, {}, "makefile");
    assert.equal(lowercase.passed, true, String(lowercase.detail));
    // All three present: GNUmakefile's recipe is the tree's, and the other two are not
    // read. The wrong file here is the one that would be refused if it were read.
    const precedence = await testsGate(refused, { makefile: honest, Makefile: honest }, "GNUmakefile");
    assert.equal(precedence.passed, false, String(precedence.detail));
    assert.match(String(precedence.detail), /test command refused: make test/);
});
