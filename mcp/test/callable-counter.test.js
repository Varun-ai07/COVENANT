/**
 * The callable counter does not count control-flow lines.
 *
 * `while (value >= 1024) {` matches the `modifier* NAME(...) {` shape as surely
 * as a method does, and it used to be counted. On `verifier/calibration/fixtures/
 * small-library` - one module, five exported functions, and a while loop inside
 * one of them - the report said "drawn from 5 of 6 callables the suite exercises"
 * beside "5 of 5 public callables named by the suite": the same report, two
 * denominators, and the sixth "callable" was the fixture's own loop.
 *
 * Both directions are pinned here, because the cheap repair is worse than the
 * bug. Adding words to one exclusion list hides a method actually called `match`
 * (a String method in JavaScript, a statement in Rust), so the exclusion is per
 * language and the second test is the one that fails if it stops being.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { callableNames, callableScan } from "../src/lib/verify.js";
/** A package of five exported functions, one loop and one guard. */
const SMALL_LIBRARY = `const UNITS = ["B", "KiB", "MiB"];

export function scaleOf(bytes) {
  let value = bytes;
  while (value >= 1024) {
    value = value / 1024;
  }
  return value;
}

export function toUnit(bytes, unit) {
  if (unit < 0) throw new RangeError("unknown unit");
  return bytes;
}

export function format(bytes) {
  for (const unit of UNITS) bytes = unit;
  return bytes;
}

export const parse = (text) => Number(text);
export const isBytes = (text) => text !== "";

export default function report(bytes) {
  return format(bytes);
}
`;
test("a loop or a guard is not one of the callables a package offers", () => {
    const names = callableNames(SMALL_LIBRARY, "src/bytes.js");
    assert.deepEqual(names.slice().sort(), ["format", "isBytes", "parse", "report", "scaleOf", "toUnit"], "five functions, a default export and a bound lambda are the whole surface");
    for (const word of ["while", "if", "for"]) {
        assert.ok(!names.includes(word), `\`${word}\` opens a block; it does not offer a callable`);
    }
});
test("a method named after a keyword in another language is still a callable", () => {
    const names = callableNames("class Matcher {\n  match (pattern) {\n    return 1;\n  }\n\n  filter (fn) {\n    return fn;\n  }\n\n  map (fn) {\n    return fn;\n  }\n}\n", "src/matcher.js");
    assert.deepEqual(names.slice().sort(), ["filter", "map", "match"], "JavaScript reserves none of these three, so each is a definition here");
});
test("a definition that carries a return type is a callable", () => {
    // C, C++, Java and C# write the return type between the modifiers and the
    // name, and this counter read none of them: every one of these shapes returned
    // [] against the counter before it, so a tree in any of those languages
    // contributed almost nothing to the callable count beside the score.
    assert.deepEqual(callableNames("int main (void) {\n  return 0;\n}\n", "src/m.c"), ["main"]);
    assert.deepEqual(callableNames("public int size () {\n    return 1;\n  }\n", "src/A.java"), ["size"]);
    assert.deepEqual(callableNames("private static string Name (int x) {\n  return \"\";\n}\n", "src/A.cs"), ["Name"]);
    assert.deepEqual(callableNames("std::string label (const std::string &name) {\n  return name;\n}\n", "src/l.cpp"), ["label"]);
});
test("the typed shape does not read a statement as a definition", () => {
    // `else if (x) {` has the typed shape with `if` where the name would be, and a
    // word that opens a block is not an identifier in that language. An untyped
    // definition that was already counted stays counted, exactly once.
    assert.deepEqual(callableNames("else if (ready) {\n  go();\n}\n", "src/m.js"), []);
    assert.deepEqual(callableNames("if (ready) {\n  go();\n}\n", "src/m.c"), []);
    assert.deepEqual(callableNames("class S {\n  match (p) {\n    return p;\n  }\n}\n", "src/m.js"), ["match"]);
    // A return type after the argument list is not this shape, so a Rust function
    // is still not read here - and its match statement is not either.
    assert.deepEqual(callableNames("fn pick(x: u32) -> u32 {\n    match (x, 1) {\n        _ => 0,\n    }\n}\n", "src/pick.rs"), []);
});
test("a lambda bound to a name is a callable", () => {
    assert.deepEqual(callableNames("export const total = (items) => items.length;\n", "src/total.js"), ["total"]);
});
test("the same word is a statement where the language reserves it", () => {
    // Rust reserves `match`, so a tuple-scrutinee match arm opens a statement and
    // is not a callable there, while the same shape in a .js file is a method.
    const names = callableNames("fn pick(x: u32) -> u32 {\n    match (x, 1) {\n        _ => 0,\n    }\n}\n", "src/pick.rs");
    assert.ok(!names.includes("match"), "a Rust match statement is not a callable");
});
test("both counters count the same six callables in this fixture", () => {
    // Scoped to this fixture on purpose. The two counters agree here because it
    // holds no method named after a keyword in another language; the next test is
    // the shape where they do not.
    const names = callableNames(SMALL_LIBRARY, "src/bytes.js");
    const scan = callableScan(SMALL_LIBRARY, "src/bytes.js");
    assert.equal(scan.starts.length, 6, "the scan finds five functions, a default export and a bound lambda");
    assert.equal(names.length, 6);
});
test("the scan and the name counter diverge on a method named match", () => {
    // The known asymmetry, asserted rather than arranged away. The scan calls
    // isCallableStart, which takes no file and so excludes the union: `match (p) {`
    // is not a callable start to it, and its body lines are not counted as logic.
    // The name counter reads the file's language, where `match` is no keyword, so
    // the method is a callable. Closing this moves code_substance and is tracked
    // separately; until then the divergence is a fact with a test, not a gap in one.
    const matcher = "class M {\n  match (p) {\n    return p;\n  }\n}\n";
    assert.deepEqual(callableNames(matcher, "src/m.js"), ["match"]);
    assert.equal(callableScan(matcher, "src/m.js").starts.length, 0, "the scan still uses the union");
});
test("a language with no entry excludes nothing", () => {
    // C and C++ are source files here and allow `match` and `loop` as function
    // names. A fallback to the union stopped counting them, which is the failure
    // the union is supposed to prevent, one language over.
    assert.deepEqual(callableNames("match (int x) {\n  return x;\n}\n", "src/m.c"), ["match"]);
    assert.deepEqual(callableNames("loop (int x) {\n  return x;\n}\n", "src/m.cpp"), ["loop"]);
    assert.ok(!callableNames("while (x) {\n  x = x - 1;\n}\n", "src/m.c").includes("while"), "a C while opens a block and is not a callable");
    // An extension the table does not name is not guessed at either: over-counting
    // is the safe direction.
    assert.deepEqual(callableNames("match (p) {\n  return 1;\n}\n", "src/m.zz"), ["match"]);
});
test("a statement whose prefix is one bare word is not a definition", () => {
    // Measured, not imagined: each of these read as a definition before the
    // lookahead, and each would have added a phantom to the denominator - the
    // `while` failure one shape over. They are goroutine launch, defer, returning
    // a closure, and an anonymous class.
    assert.deepEqual(callableNames("go func () {\n}", "src/x.go"), [], "a goroutine launch is not a definition");
    assert.deepEqual(callableNames("defer func () {\n}", "src/x.go"), [], "a defer is not a definition");
    assert.deepEqual(callableNames("return func () {\n}", "src/x.go"), [], "returning a closure is not a definition");
    assert.deepEqual(callableNames("new Runnable () {\n}", "src/X.java"), [], "an anonymous class is not a definition");
});
test("a definition with a trailing qualifier or a leading annotation is a callable", () => {
    // Also measured: the shape wanted the brace straight after the parameter list,
    // so every qualified C++ definition and every annotated Java one was missed.
    assert.deepEqual(callableNames("void foo () const {\n}", "src/x.cpp"), ["foo"]);
    assert.deepEqual(callableNames("void foo () override {\n}", "src/x.cpp"), ["foo"]);
    assert.deepEqual(callableNames("void foo () noexcept {\n}", "src/x.cpp"), ["foo"]);
    assert.deepEqual(callableNames("void foo () final {\n}", "src/x.cpp"), ["foo"]);
    assert.deepEqual(callableNames("@Override public int size () {\n}", "src/X.java"), ["size"]);
    assert.deepEqual(callableNames("void foo () const noexcept override {\n}", "src/x.cpp"), ["foo"]);
});
test("new is a modifier in C# and a statement word in Java", () => {
    // One list cannot be right about both: `new public void Foo () {` is a real
    // C# definition that hides a base member, and `new Runnable () {` is a Java
    // anonymous class. The Go case runs in the same test so a repair that loosens
    // the lookahead for every language cannot pass it.
    assert.deepEqual(callableNames("new public void Foo () {\n}", "src/X.cs"), ["Foo"]);
    assert.deepEqual(callableNames("public new void Foo () {\n}", "src/X.cs"), ["Foo"]);
    assert.deepEqual(callableNames("new Runnable () {\n}", "src/X.java"), []);
    assert.deepEqual(callableNames("go func () {\n}", "src/x.go"), []);
});
