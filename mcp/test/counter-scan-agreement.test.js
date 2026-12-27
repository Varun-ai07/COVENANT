/**
 * The counter and the scan answer one question about a line, and this is the
 * table where they have to meet.
 *
 * `callableNames` says which names a line defines; `callableScan` says which
 * lines start a callable. They are deliberately two shapes - the scan reads
 * more, because a definition whose parameter list wraps ends the line at the
 * `(` and the counter needs the whole signature - but the *judgement about a
 * name* has to be one answer. It was not: the reserved-word rule lived in the
 * counter's shapes and in one `ext === ".c"` branch of the scan, so `int
 * volatile (` was a callable start in one engine and not a definition in the
 * other. The fix that closed that gap is what this table pins, and it is written
 * as agreement rather than as expected values on purpose: a rule added to one
 * engine and not the other fails here without anyone having to remember to
 * update an expectation.
 *
 * Three readings of each (word, extension) pair:
 *   complete  `int WORD (int x) {`  - both engines must return the same verdict
 *   wrapped   `int WORD (`          - the scan must return the complete verdict
 *   bare      `WORD (t) {`          - both engines must return the same verdict
 *
 * The wrapped reading is the one that moved: a name the language reserves is not
 * a definition whether or not the parameter list fits on the line.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { callableNames, callableScan } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
const EXTS = [
    ".c", ".h", ".hpp", ".hh", ".cpp", ".cc", ".cxx", ".m", ".mm",
    ".java", ".kt", ".cs", ".js", ".ts", ".rs", ".go", ".php", ".sol",
];
// Python is left out on purpose: its definitions are `def`-shaped, so the counter
// reads no C-style signature there and the scan's generic signature shape is the
// documented place the two read different shapes. The table is about the languages
// whose typed shape both engines read.
const WORDS = [
    // Reserved in at least one language this reads, and ordinary names in another.
    "const", "static", "volatile", "inline", "register", "auto", "signed", "unsigned",
    "class", "delete", "public", "private", "protected", "package", "import",
    "interface", "var", "typeof", "function", "extends", "implements", "final",
    "instanceof", "fn", "let", "async", "def", "func", "override",
    // Words that open a statement or a block.
    "return", "else", "case", "do", "try", "throw", "await", "goto", "break",
    "continue", "if", "for", "while", "when", "catch", "yield", "new",
    // Names no language here reserves.
    "render", "parse", "handle", "size", "deleteItem", "slug",
];
const SHAPES = [
    { name: "complete", line: (word) => `int ${word} (int x) {` },
    { name: "wrapped", line: (word) => `int ${word} (` },
    { name: "bare", line: (word) => `${word} (t) {` },
    // The shape this table could not produce when it first read 0: a bare method name
    // whose parameter list wrapped. It has no type before the name and no closing
    // paren, which is exactly what made both engines judge it as an identifier and
    // hide every wrapped JavaScript method named with a keyword.
    { name: "bare-wrapped", line: (word) => `${word} (` },
];
function names(line, ext) {
    return callableNames(`${line}\n`, `src/x${ext}`);
}
function starts(line, ext) {
    return callableScan(`${line}\n`, `src/x${ext}`).starts.length;
}
/**
 * The narrow claim, on its own: a C reserved word is not a definition in either
 * reading.
 *
 * This is the row that has a history. `int volatile (` was a callable start in the
 * scan and not a definition in the counter, because the scan's signature branch
 * consulted the reserved list only for `.c` and the counter's typed shape consulted
 * it everywhere. Measured by this test: 8 disagreements at f56809f's parent, 0 at
 * f56809f, which is the commit that closed them. `.h` and `.cpp` inherit the same
 * question through the C++ list and are covered by the table below, where the same
 * reading of `const` and `static` was still split until the scan stopped asking the
 * question per extension.
 */
test("a C reserved word is not a definition in either reading", () => {
    const reserved = ["const", "static", "volatile", "inline", "register", "auto", "signed", "unsigned"];
    const disagreements = [];
    for (const word of reserved) {
        const complete = `int ${word} (int x) {`;
        const wrapped = `int ${word} (`;
        const counted = names(complete, ".c").length > 0;
        if (counted !== starts(complete, ".c") > 0) {
            disagreements.push(`.c ${word}: counter and scan disagree about \`${complete}\``);
        }
        if (counted !== starts(wrapped, ".c") > 0) {
            disagreements.push(`.c ${word}: the wrapped form \`${wrapped}\` is read differently from the complete line`);
        }
    }
    assert.deepEqual(disagreements, [], `${disagreements.length} of ${reserved.length * 2} readings disagree:\n${disagreements.join("\n")}`);
});
test("the counter and the scan agree about every name in the table", () => {
    const disagreements = [];
    let rows = 0;
    for (const ext of EXTS) {
        for (const word of WORDS) {
            const complete = SHAPES[0].line(word);
            const wrapped = SHAPES[1].line(word);
            const bare = SHAPES[2].line(word);
            const bareWrapped = SHAPES[3].line(word);
            const counted = names(complete, ext).length > 0;
            const scanned = starts(complete, ext) > 0;
            const wrappedScan = starts(wrapped, ext) > 0;
            const bareCounted = names(bare, ext).length > 0;
            const bareScanned = starts(bare, ext) > 0;
            rows += 1;
            if (counted !== scanned) {
                disagreements.push(`${ext} ${word}: counter ${counted ? "names" : "passes"} \`${complete}\`, scan ${scanned ? "starts" : "passes"} it`);
            }
            if (wrappedScan !== counted) {
                disagreements.push(`${ext} ${word}: wrapped \`${wrapped}\` is ${wrappedScan ? "a start" : "not a start"} but the complete line is ${counted ? "a definition" : "not a definition"}`);
            }
            if (bareCounted !== bareScanned) {
                disagreements.push(`${ext} ${word}: counter ${bareCounted ? "names" : "passes"} \`${bare}\`, scan ${bareScanned ? "starts" : "passes"} it`);
            }
            const bareWrappedScanned = starts(bareWrapped, ext) > 0;
            if (bareWrappedScanned !== bareCounted) {
                disagreements.push(`${ext} ${word}: \`${bareWrapped}\` is ${bareWrappedScanned ? "a start" : "not a start"} but \`${bare}\` is ${bareCounted ? "a definition" : "not a definition"}`);
            }
        }
    }
    assert.deepEqual(disagreements, [], `${disagreements.length} disagreement(s) across ${rows} rows of ${EXTS.length} extensions x ${WORDS.length} words:\n${disagreements.slice(0, 40).join("\n")}`);
});
/**
 * A word that is a legal method name and an illegal statement is a start when it
 * names a method and not when it opens a statement.
 *
 * This is the case the first version of the table could not express, and the reason
 * it read 0 while a real method left the denominator: `class (` and `const (` are
 * bare method names whose parameter list wrapped, so no type precedes them and the
 * method table answers - while `new Thing();` and `const x = 1;` are statements and
 * start nothing.
 */
test("a keyword name is a start as a wrapped method and not as a statement", () => {
    for (const ext of [".js", ".ts"]) {
        for (const word of ["new", "class", "const", "var", "extends", "delete"]) {
            assert.equal(starts(`${word} (`, ext), 1, `\`${word} (\` is a wrapped method in ${ext}`);
            assert.deepEqual(names(`${word} (t) {`, ext), [word], `\`${word} (t) {\` is a method in ${ext}`);
        }
        for (const line of ["new Thing();", "const x = 1;", "var y;", "delete obj.key;", "typeof x;"]) {
            assert.equal(starts(line, ext), 0, `\`${line}\` is a statement, not a start`);
        }
    }
});
/**
 * A module keyword is not a definition modifier.
 *
 * `export` and `default` sit before a declaration, never before a method name, so
 * `export default class (` is not a definition in any language this reads - it is not
 * valid JavaScript at all, because a class declaration takes a name or a `{` after
 * `class` and a method in a class body cannot carry `export`. The two lists that
 * judge the shape agree by refusing it: the position decision does not treat those
 * words as modifiers, and the start regex is not widened to reach a two-word prefix.
 * `static class (` is the control - a real modifier still names a wrapped method.
 */
test("a module keyword does not make a wrapped line a definition", () => {
    for (const ext of [".js", ".ts"]) {
        for (const line of ["export default class (", "export class (", "default class ("]) {
            assert.equal(starts(line, ext), 0, `\`${line}\` is not a definition in ${ext}`);
        }
        assert.deepEqual(names("export function foo () {", ext), ["foo"], `an exported function keeps its name in ${ext}`);
        assert.equal(starts("export function foo () {", ext), 1, `an exported function is still a start in ${ext}`);
        assert.equal(starts("static class (", ext), 1, `a real modifier still names a wrapped method in ${ext}`);
    }
});
/**
 * `default` is reserved in JavaScript, and the reserved list was missing it.
 *
 * `export default (` is not a definition in any reading. `export default` takes an
 * expression, so the `(` after it opens a parenthesised expression rather than a
 * parameter list, and a module keyword cannot sit in the type position of a
 * signature. The counter already refused the line - no shape names it - while the
 * scan counted it, because the wrapped signature shape reads `export` as a return
 * type and `default` as the name, and `default` was not in the list that says
 * which words cannot be one. It is now, which is where `export` already was.
 *
 * `default (t) {` is the control: a line that opens with the name routes it to the
 * method position, so it keeps naming and starting.
 *
 * `get default () {` is the second control, and it is the one that used to fail.
 * An accessor line falls to the typed shape, which read `get` as a return type and
 * `default` as an identifier, and the reserved table refused it - in the counter and
 * in the scan alike. A getter named `default` is a definition, and a property name
 * may be any IdentifierName, so the name behind an accessor keyword is judged as a
 * method name. `get class () {` rides with it, having been refused the same way
 * before `default` was ever in the list.
 */
test("a reserved word cannot be the name after a type, wrapped or not", () => {
    for (const ext of [".js", ".ts"]) {
        assert.equal(starts("export default (", ext), 0, `\`export default (\` is not a start in ${ext}`);
        assert.deepEqual(names("export default (", ext), [], `\`export default (\` names nothing in ${ext}`);
        assert.equal(starts("export default function foo () {", ext), 1, `an exported default function is still a start in ${ext}`);
        assert.deepEqual(names("export default function foo () {", ext), ["foo"], `an exported default function keeps its name in ${ext}`);
        assert.equal(starts("default (t) {", ext), 1, `a method named default is still a start in ${ext}`);
        assert.deepEqual(names("default (t) {", ext), ["default"], `a method named default keeps its name in ${ext}`);
        // The second control: an accessor keyword makes the name a property name, so a
        // reserved word after it names a getter rather than failing as an identifier.
        assert.equal(starts("get default () {", ext), 1, `a getter named default is a start in ${ext}`);
        assert.deepEqual(names("get default () {", ext), ["default"], `a getter named default keeps its name in ${ext}`);
        assert.equal(starts("get class () {", ext), 1, `a getter named class is a start in ${ext}`);
        assert.deepEqual(names("get class () {", ext), ["class"], `a getter named class keeps its name in ${ext}`);
        // A member modifier is the same keyword shape: `static default () {` and
        // `async default () {` are methods named `default` in a class body.
        assert.equal(starts("static default () {", ext), 1, `a static method named default is a start in ${ext}`);
        assert.deepEqual(names("static default () {", ext), ["default"], `a static method named default keeps its name in ${ext}`);
        assert.equal(starts("async default () {", ext), 1, `an async method named default is a start in ${ext}`);
        // And a generator: the asterisk is part of the shape, so the name behind it is a
        // property name too. `* each () {` already counted, which is what made the
        // asymmetry visible - the plain name passed and the reserved one did not.
        assert.equal(starts("* default () {", ext), 1, `a generator named default is a start in ${ext}`);
        assert.deepEqual(names("* default () {", ext), ["default"], `a generator named default keeps its name in ${ext}`);
        assert.deepEqual(names("* each () {", ext), ["each"], `a generator named each keeps its name in ${ext}`);
        assert.deepEqual(names("async default () {", ext), ["default"], `an async method named default keeps its name in ${ext}`);
        // And the identifier position still refuses the same words: the accessor rule is
        // about the keyword in front of the name, not about the word.
        assert.equal(starts("const default = 1", ext), 0, `an identifier named default is still refused in ${ext}`);
    }
});
