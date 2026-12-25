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
 *
 * The exclusion is read from the file by both counters. The logic-line scan used
 * to read a union of every language's words, so a JavaScript method named `match`
 * was a callable to `callableNames` and not a callable start to `callableScan`:
 * its body lines were not logic and mutation had no line to draw from there. The
 * last test in this file is that agreement, and it fails against the old scan.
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
    // Scoped to this fixture on purpose: it holds no method named after a keyword
    // in another language, so agreement here is the easy half. The shape where the
    // two used to disagree has its own test below.
    const names = callableNames(SMALL_LIBRARY, "src/bytes.js");
    const scan = callableScan(SMALL_LIBRARY, "src/bytes.js");
    assert.equal(scan.starts.length, 6, "the scan finds five functions, a default export and a bound lambda");
    assert.equal(names.length, 6);
});
test("the scan and the name counter agree on a method named match", () => {
    // This is the assertion that fails against the old scan. `match` is not
    // reserved in JavaScript, so the method is a callable, and the scan has to say
    // so with the same file in hand: its definition line is the start mutation
    // draws from and its body line is logic. Read the union instead and both go
    // missing - a JavaScript method named `match`, `loop` or `foreach` was counted
    // by the name counter and invisible to the logic-line scan.
    const matcher = "class M {\n  match (p) {\n    return p;\n  }\n}\n";
    assert.deepEqual(callableNames(matcher, "src/m.js"), ["match"]);
    const scan = callableScan(matcher, "src/m.js");
    assert.deepEqual(scan.starts, [1], "the method named match is a callable start in JavaScript");
    assert.deepEqual(scan.bodies, [2], "its body line is logic, and a place mutation may draw from");
    assert.equal(scan.count, 2, "the definition and its body line, and nothing else");
    // The same shape in Rust is a match statement, and neither counter counts it.
    const rust = "fn pick(x: u32) -> u32 {\n    match (x, 1) {\n        _ => 0,\n    }\n}\n";
    assert.ok(!callableNames(rust, "src/pick.rs").includes("match"));
    assert.deepEqual(callableScan(rust, "src/pick.rs").starts, [0], "only the fn is a callable start");
});
test("every word in one language's list is still a callable in another", () => {
    // The scan reads the file, so a word excluded for one language is counted for
    // the next. Each of these is a legal method name where it is written, and each
    // was invisible to the scan while it read the union.
    for (const [word, file] of [
        ["match", "src/m.js"],
        ["loop", "src/m.js"],
        ["foreach", "src/m.js"],
        ["when", "src/m.js"],
        ["until", "src/m.js"],
    ]) {
        const source = `class K {\n  ${word} (x) {\n    return x;\n  }\n}\n`;
        assert.deepEqual(callableNames(source, file), [word], `${word} is a method name in ${file}`);
        assert.deepEqual(callableScan(source, file).starts, [1], `${word} is a callable start to the scan too`);
    }
    // And the words that are statements everywhere read as statements on both sides.
    for (const [word, file] of [
        ["while", "src/m.js"],
        ["switch", "src/m.js"],
        ["if", "src/m.cs"],
    ]) {
        const source = `${word} (x) {\n  go();\n}\n`;
        assert.ok(!callableNames(source, file).includes(word), `${word} is not a callable in ${file}`);
        assert.deepEqual(callableScan(source, file).starts, [], `${word} is not a callable start in ${file}`);
    }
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
    // And the scan agrees there too, because an unnamed extension excludes nothing
    // for it as well: `match` is a callable start, and its body line is logic.
    assert.deepEqual(callableScan("match (p) {\n  return 1;\n}\n", "src/m.zz").starts, [0]);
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
test("the scan reads every shape the counter reads", () => {
    // #28 made both counters share the control-flow rule and left the shape rule
    // split: the scan's own return-type pattern read neither a leading annotation
    // nor a trailing qualifier, so both of these were callables to the counter and
    // zero callable starts to the scan. No start line means no logic line and
    // nothing for mutation to draw from - the word-list defect one layer down.
    const annotated = "@Override public int size () {\n    return 1;\n  }\n";
    const qualified = "void foo () const {\n  return;\n}\n";
    for (const [source, file] of [
        [annotated, "src/X.java"],
        [qualified, "src/x.cpp"],
    ]) {
        const names = callableNames(source, file);
        assert.equal(names.length, 1, `the counter reads one callable in ${file}`);
        const scan = callableScan(source, file);
        assert.deepEqual(scan.starts, [0], `the scan reads the same definition in ${file}`);
        assert.equal(scan.count, 2, "the definition and its body line are both logic");
        assert.deepEqual(scan.bodies, [1], "and the body line is a place mutation may draw from");
    }
});
test("every shape the counter reads is a callable start to the scan", () => {
    // The invariant, pinned rather than described: a definition the counter counts
    // is never zero callable starts to the scan. The other direction is open on
    // purpose - the scan reads the `fn`/`func` keyword shapes and a wrapped
    // parameter list, which the counter's typed shape cannot - so the relation is
    // one-way and the Rust case at the end pins the one-way part instead of
    // asserting a symmetry the code does not have.
    const shapes = [
        ["export function scale (bytes) {\n  return bytes;\n}\n", "src/b.js"],
        ["export const parse = (text) => Number(text);\n", "src/b.js"],
        ["class S {\n  match (p) {\n    return p;\n  }\n}\n", "src/m.js"],
        ["@Override public int size () {\n  return 1;\n}\n", "src/X.java"],
        ["void foo () const {\n  return;\n}\n", "src/x.cpp"],
        ["yield (int x) {\n  return x;\n}\n", "src/x.cpp"],
        ["int main (void) {\n  return 0;\n}\n", "src/m.c"],
        ["private static string Name (int x) {\n  return \"\";\n}\n", "src/A.cs"],
        ["def scale (bytes):\n    return bytes\n", "src/b.py"],
    ];
    for (const [source, file] of shapes) {
        const names = callableNames(source, file);
        assert.ok(names.length > 0, `the counter reads a callable in ${file}`);
        assert.equal(callableScan(source, file).starts.length, names.length, `the scan reads the same number of callable starts in ${file}`);
    }
    // And the one-way part: a Rust definition carries its return type after the
    // parameter list, so the counter's typed shape cannot read it while the scan's
    // keyword shape can. Pinned so a later symmetry fix cannot drop it from the
    // scan, which is the denominator mutation draws from.
    const rust = "fn pick(x: u32) -> u32 {\n  return x;\n}\n";
    assert.deepEqual(callableNames(rust, "src/pick.rs"), [], "the counter's typed shape cannot read it");
    assert.deepEqual(callableScan(rust, "src/pick.rs").starts, [0], "the scan's keyword shape can");
});
test("yield is a definition where the language does not reserve the word", () => {
    // C++ reserves `co_yield`, not `yield`, so this is a constructor for a class
    // called `yield`. `yield` sat in the one statement-word list every language
    // shared, so the counter counted it and the scan did not - an exclusion hiding
    // a definition in a language that allows the word, which #24's floor forbids.
    const cpp = "yield (int x) {\n  return x;\n}\n";
    assert.deepEqual(callableNames(cpp, "src/x.cpp"), ["yield"]);
    assert.deepEqual(callableScan(cpp, "src/x.cpp").starts, [0], "the scan reads it too");
    // Where the word is reserved it opens a statement, and a statement is not a
    // definition there. Rust is in that list; C, Go, Java and C# are not.
    for (const file of ["src/x.rs", "src/x.py", "src/x.rb"]) {
        assert.deepEqual(callableNames(cpp, file), [], `yield is reserved in ${file}`);
        assert.deepEqual(callableScan(cpp, file).starts, [], `yield is not a callable start in ${file}`);
    }
    // JavaScript reserves `yield` as an identifier and not as a property name, so
    // the bare method shape counts there: `class R { yield (x) {} }` is a method.
    assert.deepEqual(callableNames(cpp, "src/x.js"), ["yield"], "a JS method may be named yield");
    assert.deepEqual(callableNames(cpp, "src/x.go"), ["yield"], "Go reserves no such word");
    assert.deepEqual(callableNames("int yield (int x) {\n  return x;\n}\n", "src/X.java"), ["yield"], "Java's yield may name a method");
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
test("a bare method name may be any IdentifierName in JavaScript and TypeScript", () => {
    // `do`, `catch`, `try` and `await` are reserved as identifiers and legal as
    // property names, and the bare `NAME (args) {` shape is the method shape this
    // counter already reads - `match (p) {` is pinned as a definition above. The
    // statement-word guard was applied to the bare shape as though it captured an
    // identifier, which took every one of these methods out of the count.
    const words = "class B {\n  do (t) {}\n  catch (e) {}\n  try (f) {}\n  await (p) {}\n}\n";
    for (const file of ["src/b.js", "src/b.ts"]) {
        assert.deepEqual(callableNames(words, file), ["do", "try", "await"], `the statement words count again in ${file}`);
        assert.deepEqual(callableScan(words, file).starts.length, 3, `and they are callable starts in ${file}`);
    }
    // `catch (e) {` is still excluded, by the control-flow rule rather than by the
    // statement-word guard: at statement position it opens a block, and this
    // counter reads text with no parse, so it cannot tell a class body from a
    // statement. The four words above are the ones the shape guard was hiding.`catch` is a control-flow word in JavaScript for that reason and stays one.
    const reserved = "class Rows {\n  constructor (i) {}\n  yield (x) {}\n  return (x) {}\n  match (p) {}\n}\n";
    assert.deepEqual(callableNames(reserved, "src/rows.js"), ["constructor", "yield", "return", "match"]);
    // A statement that opens a block is still not a definition: the words are
    // excluded where they open one, which is a different question from whether
    // they may name a method.
    assert.deepEqual(callableNames("return (x) {\n}", "src/x.rs"), []);
    assert.deepEqual(callableNames("yield (x) {\n}", "src/x.rs"), []);
});
test("co_yield is the word C++ reserves, not yield", () => {
    // The bare shape reads `co_yield (int x) {` as a definition called `co_yield`,
    // and C++ reserves it, so it opens a statement there. `yield` stays a legal
    // constructor name, and neither word is in the list for C.
    assert.deepEqual(callableNames("co_yield (int x) {\n}", "src/x.cpp"), []);
    assert.deepEqual(callableNames("co_yield (int x) {\n}", "src/x.h"), []);
    assert.deepEqual(callableNames("co_yield (int x) {\n}", "src/x.c"), ["co_yield"], "C reserves neither word");
    assert.deepEqual(callableNames("yield (int x) {\n}", "src/x.cpp"), ["yield"]);
});
test("Kotlin does not reserve new, so it cannot name a bare method", () => {
    // The entry was wrong: Kotlin has no `new` keyword, so the bare shape counting
    // `new (int x) {` as nothing was an exclusion with no reservation behind it.
    // No valid Kotlin definition takes that shape, which is why it had no measured
    // effect - but the entry goes rather than staying wrong.
    assert.deepEqual(callableNames("new (int x) {\n}", "src/x.kt"), ["new"]);
    assert.deepEqual(callableNames("fun new (b: Int) {\n}", "src/x.kt"), ["new"]);
});
test("a dotted call is not a definition", () => {
    // `app.use(function (req, res, next) {` is a call whose argument is a function,
    // and the typed shape read it as `app.` + `use(...)` + `{`. Harmless while only
    // the counter saw it; not harmless once the scan asked the counter, because a
    // call became a logic line and a mutant candidate - on express it moved the
    // draw into test code and examples the suite does not run.
    for (const src of [
        "app.use(function(req, res, next){\n});\n",
        "req.session.regenerate(function(){\n});\n",
        "hash({ password: pass }, function (err, pass, salt, hash) {\n});\n",
    ]) {
        assert.deepEqual(callableNames(src, "examples/auth/index.js"), [], `names nothing: ${src}`);
        assert.deepEqual(callableScan(src, "examples/auth/index.js").starts, [], `and is not a start: ${src}`);
    }
    // A qualified name is a definition, and `::` is not `.`.
    assert.deepEqual(callableNames("ns::name (int x) {\n}", "src/x.cpp"), ["name"]);
    assert.deepEqual(callableNames("std::string name () {\n}", "src/x.cpp"), ["name"]);
    // A method whose name is a plain word still counts.
    assert.deepEqual(callableNames("class S {\n  match (p) {\n  }\n}\n", "src/s.js"), ["match"]);
    assert.deepEqual(callableNames("class M {\n  get (key) {\n  }\n}\n", "src/m.js"), ["get"]);
});
test("the dotted rule exempts the languages whose definitions carry a dot", () => {
    // Kotlin extension functions and C# explicit interface implementations name a
    // definition with a dot in it. Applying the member-access rule there drops a
    // whole file of definitions out of the count, and Kotlin trees are scored: the
    // logic-line floor can fail a good tree on it.
    assert.deepEqual(callableNames("fun String.slug (x: Int) {\n}", "src/S.kt"), ["slug"]);
    assert.deepEqual(callableScan("fun String.slug (x: Int) {\n}", "src/S.kt").starts, [0]);
    assert.deepEqual(callableNames("void IDisposable.Dispose (int x) {\n}", "src/A.cs"), ["Dispose"]);
    assert.deepEqual(callableNames("public void IFoo.Bar (int x) {\n}", "src/A.cs"), ["Bar"]);
    // And the rule still holds where it applies.
    assert.deepEqual(callableNames("app.use(function(req, res, next){\n});\n", "examples/auth/index.js"), []);
});
test("only a function literal makes a line a call", () => {
    // The word alone is not evidence: a parameter type named std::function and a
    // parameter named functionName both appear in real definitions.
    assert.deepEqual(callableNames("Foo (std::function cb) {\n}", "src/x.cpp"), ["Foo"]);
    assert.deepEqual(callableScan("Foo (std::function cb) {\n}", "src/x.cpp").starts, [0]);
    assert.deepEqual(callableNames("set (functionName) {\n}", "src/x.js"), ["set"]);
    // A literal still does.
    assert.deepEqual(callableNames("hash({ password: pass }, function (err, pass) {\n});\n", "src/x.js"), []);
    assert.deepEqual(callableNames("app.use((req, res) => {\n});\n", "src/x.js"), []);
});
test("a generator argument is a function literal, not a definition", () => {
    // `co(function* () {` is the express false positive one token over: the same
    // shape as `app.use(function (req, res, next) {`, a call whose last argument is
    // a generator, read as a definition named after its callee in both a .js and a
    // .ts file. Because the scan asks the counter, it was a logic line and a
    // mutation candidate too.
    for (const file of ["src/x.js", "src/x.ts"]) {
        for (const src of ["co(function* () {", "it('works', function* () {", "run(function* main() {"]) {
            assert.deepEqual(callableNames(src, file), [], `${file}: ${src} names nothing`);
            assert.deepEqual(callableScan(src, file).starts, [], `${file}: ${src} is not a start`);
        }
        // A definition that is a generator is still a definition.
        assert.deepEqual(callableNames("function* main() {", file), ["main"]);
        assert.deepEqual(callableScan("function* main() {", file).starts, [0]);
    }
    // The forms that were already read as literals still are, and the word alone is
    // still not one.
    for (const src of [
        "app.use(function (req, res) {",
        "app.use(function(req, res){",
        "app.use(async function (req, res) {",
        "app.use((req, res) => {",
    ]) {
        assert.deepEqual(callableNames(src, "src/x.js"), [], src);
    }
    assert.deepEqual(callableNames("set (functionName) {", "src/x.js"), ["set"]);
    assert.deepEqual(callableNames("Foo (std::function cb) {", "src/x.cpp"), ["Foo"]);
});
function assertCReservedWordIsNotAName(word) {
    const source = `int ${word} (int x) {\n}`;
    assert.deepEqual(callableNames(source, "src/x.c"), [], `${word} is a C keyword, not a definition name`);
    assert.deepEqual(callableScan(source, "src/x.c").starts, [], `${word} is not a C callable start`);
}
test("C volatile is not a definition or callable start", () => {
    assertCReservedWordIsNotAName("volatile");
});
test("C inline is not a definition or callable start", () => {
    assertCReservedWordIsNotAName("inline");
});
test("C register is not a definition or callable start", () => {
    assertCReservedWordIsNotAName("register");
});
test("C auto is not a definition or callable start", () => {
    assertCReservedWordIsNotAName("auto");
});
test("C signed is not a definition or callable start", () => {
    assertCReservedWordIsNotAName("signed");
});
test("C unsigned is not a definition or callable start", () => {
    assertCReservedWordIsNotAName("unsigned");
});
test("a C definition with a reserved-word prefix keeps its name", () => {
    assert.deepEqual(callableNames("int static_fn (int x) {\n}", "src/x.c"), ["static_fn"]);
    assert.deepEqual(callableScan("int static_fn (int x) {\n}", "src/x.c").starts, [0]);
});
test("the reserved words are the language's, not a union", () => {
    // PHP 7 reserves nothing this reads as a name, and `delete` is one of the
    // commonest method names in a PHP tree.
    assert.deepEqual(callableNames("public function delete ($id) {\n}", "src/x.php"), ["delete"]);
    assert.deepEqual(callableNames("public function list ($id) {\n}", "src/x.php"), ["list"]);
    // Where a language does reserve the word, a keyword is still not a name.
    assert.deepEqual(callableNames("html: function () {\n}", "src/x.js"), []);
    // And where the language allows it, the word is a name. `async` is contextual
    // in C# and `override` is a soft keyword in Kotlin, so the union this replaced
    // excluded two definitions the languages allow - from both counters.
    assert.deepEqual(callableNames("public void async (int x) {\n}", "src/A.cs"), ["async"]);
    assert.deepEqual(callableScan("public void async (int x) {\n}", "src/A.cs").starts, [0]);
    assert.deepEqual(callableNames("fun override (x: Int) {\n}", "src/x.kt"), ["override"]);
    assert.deepEqual(callableScan("fun override (x: Int) {\n}", "src/x.kt").starts, [0]);
    // The same in the other direction: `function` is an ordinary method name in Java
    // and in C#, and a keyword only in the languages that list it.
    assert.deepEqual(callableNames("void function (int x) {\n}", "src/X.java"), ["function"]);
    assert.deepEqual(callableNames("void function (int x) {\n}", "src/x.cs"), ["function"]);
    // C++ and C reserve neither `override` nor `class`; Rust and C# reserve both.
    assert.deepEqual(callableNames("void override (int x) {\n}", "src/x.cpp"), ["override"]);
    assert.deepEqual(callableNames("void class (int x) {\n}", "src/x.c"), ["class"]);
    assert.deepEqual(callableNames("void typeof (int x) {\n}", "src/x.rs"), []);
    assert.deepEqual(callableNames("void class (int x) {\n}", "src/x.cpp"), []);
    assert.deepEqual(callableNames("void async (int x) {\n}", "src/x.rs"), []);
    assert.deepEqual(callableNames("void override (int x) {\n}", "src/x.cs"), []);
});
test("a wrapped parameter list is judged by the same name rules", () => {
    // The typed shape needs its `)` and `{` on the line, so a wrapped parameter
    // list falls through to the scan's own signature shapes. The reserved-name
    // guard has to reach that form too, or `int volatile (` is a start here and not
    // in the Rust scan - the two implementations of one question drifting apart.
    for (const word of ["volatile", "inline", "register", "auto", "signed", "unsigned"]) {
        assert.deepEqual(callableScan(`int ${word} (\n`, "src/x.c").starts, [], `int ${word} ( is not a start`);
    }
    assert.deepEqual(callableScan("int main (\n", "src/x.c").starts, [0], "a real definition is still a start");
});
