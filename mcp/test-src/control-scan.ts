/**
 * The control edit's safety property, one fixture per shape that could break it.
 *
 * A blank line inside a literal changes the literal's value while leaving every
 * non-whitespace byte where it was, so the byte comparison cannot catch it and the
 * code-state scan is the whole guard. Each fixture below is a shape where a scan that
 * is merely plausible would call a literal "code" and let the edit land inside it.
 * The assertion is always the same: no boundary inside the literal is offered, either
 * because the scan refuses the file or because the line is not in code state.
 *
 * The same fixtures exist in the binary (verifier/engine-rs/src/main.rs,
 * control_scan_tests). Two engines make the edit, so two scans have to agree about
 * where an edit is safe; a drift between them would show up as a row that refuses on
 * one side and not the other, which is exactly what this file is for.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { controlCodeState, controlEditSite } from "../src/lib/verify.js";

type Lang = "js" | "py" | "go" | "rs";

/** Every line boundary a scanner that ignored literals would offer. */
function boundaries(text: string, lang: Lang): number[] {
  const state = controlCodeState(text, lang);
  if (state === null) return [];
  const lines = text.split("\n");
  const out: number[] = [];
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!lines[i].trim() || !lines[i + 1].trim()) continue;
    if (state.end[i] && state.start[i + 1]) out.push(i);
  }
  return out;
}

function assertNoBoundary(text: string, lang: Lang, inside: number[], name: string) {
  const found = boundaries(text, lang);
  const verdict = controlCodeState(text, lang) === null ? "refused: the scan cannot classify this file" : `scanned, boundaries at [${found.join(",")}]`;
  console.log(`${name}: ${verdict}`);
  for (const line of inside) {
    assert.ok(!found.includes(line), `${name}: boundary ${line} is inside a literal, and the scan offered it`);
  }
}

nodeTest("a blank line inside a template literal is never offered", () => {
  assertNoBoundary("const s = `line1\nline2`;\nconst t = 1;\n", "js", [0], "template literal across two lines");
  assertNoBoundary("const s = `a ${ `b ${c} d` } e\nf`;\nconst t = 1;\n", "js", [0], "nested template literal");
});

nodeTest("a quote or a brace inside a regex is not a string", () => {
  assertNoBoundary("const re = /['{}]/;\nconst t = 1;\n", "js", [], "regex with a quote and a brace");
  assertNoBoundary("const re = /a\nconst t = 1;\n", "js", [0], "an unclosed regex is refused");
});

nodeTest("a line continuation inside a string is not a boundary", () => {
  assertNoBoundary('const s = "abc\\\ndef";\nconst t = 2;\n', "js", [0], "backslash continuation in a string");
});

nodeTest("a python triple-quoted string is never edited", () => {
  assertNoBoundary('doc = """first\nsecond with \' and {\nthird"""\nvalue = 1\n', "py", [0, 1], "triple-quoted string");
  assertNoBoundary("s = 'abc\\\ndef'\nvalue = 1\n", "py", [0], "backslash continuation");
});

nodeTest("a go raw string and a rune are never edited", () => {
  assertNoBoundary('s := `first\nsecond with " and {\nthird`\nv := 1\n', "go", [0, 1], "backtick raw string");
  assertNoBoundary("r := '{'\nv := 1\n", "go", [], "rune holding a brace");
});

nodeTest("a rust raw string and a nested comment are never edited", () => {
  assertNoBoundary('let s = r#"first "quote" and } \nsecond"#;\nlet t = 1;\n', "rs", [0], "raw string with hashes");
  assertNoBoundary("/* outer /* inner */ still a comment\nwith a brace } */\nlet t = 1;\n", "rs", [0], "nested block comment");
  assertNoBoundary("fn f<'a>(x: &'a str) -> char { 'x' }\nlet t = 1;\n", "rs", [], "lifetime beside a char literal");
});

nodeTest("a decorator keeps its definition attached", () => {
  // A blank line between a decorator and its def is a SyntaxError, and the decorator's
  // own line ends in `)` like a finished statement - so a rule that only asks how the
  // previous line ends would offer this boundary and break every decorated Python tree.
  // The scan calls both lines code; the site rule is what declines the edit.
  const root = mkdtempSync(join(tmpdir(), "covenant-control-"));
  writeFileSync(join(root, "app.py"), '@app.route("/")\ndef handler():\n    total = 1\n    return total\n\ndef other():\n    x = 1\n    return x\n');
  const site = controlEditSite(root, ["app.py"], []);
  rmSync(root, { recursive: true, force: true });
  if ("reason" in site) {
    console.log(`decorator fixture: refused (${site.reason})`);
    return;
  }
  console.log(`decorator fixture: site ${site.file}:${site.line + 1}`);
  assert.ok(site.line >= 2, "the boundary between a decorator and its def must not be offered");
});

nodeTest("a plain two-statement file offers its first boundary", () => {
  assert.deepEqual(boundaries("const a = 1;\nconst b = 2;\n", "js"), [0]);
});

nodeTest("an uncertain file is not edited at all", () => {
  assert.equal(controlCodeState("const a = b /c;\nconst t = 1;\n", "js"), null);
});
