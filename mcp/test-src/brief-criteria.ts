/**
 * The brief's acceptance criterion, v0: one capability, one symbol, one edge.
 *
 * The class this exists to catch: a tree where every test passes and where the
 * engine's coupling measure is satisfied only because a non-test source file sits
 * in the same directory (or an unrelated import resolves), while nothing in any
 * test calls the thing the brief asked for. Before this, that tree scores in the
 * pass band. It still scores there — v0 adds no gate and no points — but it now
 * comes back with a finding that names the capability and the missing edge.
 *
 * Every check is a node:test subtest, matching the rest of this suite.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test as nodeTest } from "node:test";
import { extractCapability, extractCapabilities, reviewBrief } from "../src/lib/brief-criteria.js";
import { isTestFile, scoreRepository } from "../src/lib/verify.js";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

/** A tree on disk, deleted when the check ends. */
async function withTree(
  files: Record<string, string>,
  fn: (dir: string) => void | Promise<void>
): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "covenant-brief-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const GO_SOURCE = `package fee

// ComputeFee returns the protocol fee for an amount, in basis points.
func ComputeFee(amount int) int {
	return amount / 100
}

func unrelated() int {
	return 1
}
`;

const GO_TEST_CALLS = `package fee

import "testing"

func TestComputeFee(t *testing.T) {
	if ComputeFee(1000) != 10 {
		t.Fatal("fee")
	}
}
`;

const GO_TEST_NEVER_CALLS = `package fee

import "testing"

func TestUnrelated(t *testing.T) {
	if unrelated() != 1 {
		t.Fatal("unrelated")
	}
}
`;

const GO_TEST_CALLS_UNDEFINED = `package fee

import "testing"

func TestFee(t *testing.T) {
	if ComputeFee(1000) != 10 {
		t.Fatal("fee")
	}
}
`;

const filesOf = (files: Record<string, string>) => Object.keys(files).sort();

// ─── extraction: how a capability is taken from prose ────────

test("a code span in the brief wins over every other token", () => {
  const capability = extractCapability(
    "A public function computes the protocol fee. The `compute_fee` function takes an amount and a tier."
  );
  assert.equal(capability?.name, "compute_fee");
  assert.equal(capability?.kind, "symbol");
});

test("an endpoint path is extracted as a path, not a symbol", () => {
  const capability = extractCapability("The server exposes GET /api/fee for a single amount.");
  assert.equal(capability?.kind, "path");
  assert.equal(capability?.name, "/api/fee");
});

test("a CLI verb named by its cue is extracted", () => {
  const capability = extractCapability("The CLI gains the subcommand named charge that takes an amount.");
  assert.equal(capability?.kind, "verb");
  assert.equal(capability?.name, "charge");
});

test("a bare camelCase token is extracted only when the brief marked nothing", () => {
  const capability = extractCapability("The fee is computed by computeFee from an amount.");
  assert.equal(capability?.name, "computeFee");
});

test("prose with no nameable capability resolves nothing", () => {
  assert.equal(extractCapability("Make it good and ship it."), null);
  assert.equal(extractCapability("The repository builds and the tests pass."), null);
  assert.equal(extractCapability(""), null);
});

test("the ranking is stable and total: same brief, same order, every call", () => {
  const brief = "The `charge` function calls the endpoint /api/fee and then charge().";
  const once = extractCapabilities(brief).map((c) => `${c.rank}:${c.kind}:${c.name}`);
  const twice = extractCapabilities(brief).map((c) => `${c.rank}:${c.kind}:${c.name}`);
  assert.deepEqual(once, twice);
  assert.equal(once[0], "1:symbol:charge");
});

// ─── the edge: defined and called ───────────────────────────

test("defined and called from a test: no finding", async () => {
  const files = { "fee.go": GO_SOURCE, "fee_test.go": GO_TEST_CALLS };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "A function `ComputeFee` returns the fee.", filesOf(files), ["fee_test.go"]);
    assert.equal(review.status, "checked");
    assert.deepEqual(review.findings, []);
    assert.match(review.note, /fee\.go:4/);
    assert.match(review.note, /fee_test\.go:6/);
  });
});

// ─── the edge: defined, never called ────────────────────────

test("defined and never called: a finding that cites the definition", async () => {
  const files = { "fee.go": GO_SOURCE, "fee_test.go": GO_TEST_NEVER_CALLS };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "A function `ComputeFee` returns the fee.", filesOf(files), ["fee_test.go"]);
    assert.equal(review.findings.length, 1);
    const finding = review.findings[0];
    assert.equal(finding.rule, "criteria/v0/uncalled");
    assert.equal(finding.category, "criteria");
    assert.equal(finding.confidence, "confirmed");
    assert.deepEqual(finding.citations, [{ path: "fee.go", line_start: 4, line_end: 4 }]);
    assert.equal(finding.absence?.side, "call");
    assert.match(finding.message, /ComputeFee/);
  });
});

// ─── the edge: called, never defined ────────────────────────

test("called and not defined: a finding that names the absence", async () => {
  const files = { "fee_test.go": GO_TEST_CALLS_UNDEFINED };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "A function `ComputeFee` returns the fee.", filesOf(files), ["fee_test.go"]);
    assert.equal(review.findings.length, 1);
    const finding = review.findings[0];
    assert.equal(finding.rule, "criteria/v0/undefined");
    assert.deepEqual(finding.citations, [{ path: "fee_test.go", line_start: 6, line_end: 6 }]);
    assert.equal(finding.absence?.side, "definition");
    assert.match(finding.absence?.detail ?? "", /no definition of ComputeFee/);
  });
});

test("neither defined nor called: a finding with both absences named", async () => {
  const files = { "unrelated.go": "package fee\n\nfunc unrelated() int {\n\treturn 1\n}\n" };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "A function `ComputeFee` returns the fee.", filesOf(files), []);
    assert.equal(review.findings.length, 1);
    assert.equal(review.findings[0].rule, "criteria/v0/absent");
    assert.deepEqual(review.findings[0].citations, []);
    assert.equal(review.findings[0].absence?.side, "both");
  });
});

// ─── no nameable capability: nothing rather than a guess ────

test("a brief that names nothing resolvable produces no finding and says why", async () => {
  const files = { "fee.go": GO_SOURCE, "fee_test.go": GO_TEST_NEVER_CALLS };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "Make the module good.", filesOf(files), ["fee_test.go"]);
    assert.equal(review.status, "unresolved");
    assert.deepEqual(review.findings, []);
    assert.equal(review.capability, null);
    assert.match(review.note, /names no resolvable capability/);
  });
});

// ─── reproducibility ────────────────────────────────────────

test("same tree, same brief, same finding id and lines, every run", async () => {
  const files = { "fee.go": GO_SOURCE, "fee_test.go": GO_TEST_NEVER_CALLS };
  await withTree(files, (dir) => {
    const a = reviewBrief(dir, "A function `ComputeFee` returns the fee.", filesOf(files), ["fee_test.go"]);
    const b = reviewBrief(dir, "A function `ComputeFee` returns the fee.", filesOf(files), ["fee_test.go"]);
    assert.deepEqual(a, b);
    assert.equal(a.findings[0].id, b.findings[0].id);
  });
});

// ─── the acceptance case, against the real engine ───────────

/** A node tree whose tests pass and whose coupling is satisfied by an unrelated import. */
function nodeTree(): Record<string, string> {
  const tierLines = Array.from({ length: 60 }, (_, i) => `  { upTo: ${(i + 1) * 1000}, rate: ${i + 1} },`).join("\n");
  return {
    "package.json": JSON.stringify(
      { name: "fee-fixture", version: "1.0.0", type: "module", scripts: { test: "node --test test/" } },
      null,
      2
    ),
    // The capability the brief asks for. Nothing in the suite calls it.
    "src/fee.js": `export const TIERS = [\n${tierLines}\n];\n\nexport function computeFee(amount) {\n  for (const tier of TIERS) {\n    if (amount <= tier.upTo) return tier.rate;\n  }\n  return 0;\n}\n`,
    // The sibling the tests do import: this is what makes the coupling measure
    // pass, and it carries real logic the suite exercises, so the substance gate
    // has mutation evidence to read. The brief's capability stays uncalled.
    "src/helper.js": [
      "export function helper(n) {",
      "  return n + 1;",
      "}",
      "",
      "export function other(n) {",
      "  return n * 2;",
      "}",
      "",
      "export function clamp(value, low, high) {",
      "  if (low > high) throw new RangeError(\"low above high\");",
      "  if (value < low) return low;",
      "  if (value > high) return high;",
      "  return value;",
      "}",
      "",
      "export function sum(values) {",
      "  let total = 0;",
      "  for (const value of values) total += value;",
      "  return total;",
      "}",
      "",
      "export function mean(values) {",
      "  if (values.length === 0) throw new RangeError(\"empty\");",
      "  return sum(values) / values.length;",
      "}",
      "",
      "export function range(n) {",
      "  const out = [];",
      "  for (let i = 0; i < n; i += 1) out.push(i);",
      "  return out;",
      "}",
      "",
    ].join("\n"),
    "test/fee.test.js": [
      'import assert from "node:assert/strict";',
      'import { test } from "node:test";',
      'import { helper, other, clamp, sum, mean, range } from "../src/helper.js";',
      "",
      'test("adds one and doubles", () => {',
      "  assert.equal(helper(1), 2);",
      "  assert.equal(helper(2), 3);",
      "  assert.equal(other(3), 6);",
      "  assert.equal(other(helper(1)), 4);",
      "});",
      "",
      'test("clamps", () => {',
      "  assert.equal(clamp(5, 0, 10), 5);",
      "  assert.equal(clamp(-1, 0, 10), 0);",
      "  assert.equal(clamp(11, 0, 10), 10);",
      "  assert.throws(() => clamp(1, 10, 0), RangeError);",
      "});",
      "",
      'test("sums and averages", () => {',
      "  assert.equal(sum([1, 2, 3]), 6);",
      "  assert.equal(sum([]), 0);",
      "  assert.equal(mean([2, 4]), 3);",
      "  assert.throws(() => mean([]), RangeError);",
      "});",
      "",
      'test("builds ranges", () => {',
      "  assert.deepEqual(range(3), [0, 1, 2]);",
      "  assert.deepEqual(range(0), []);",
      "  assert.equal(range(4).length, 4);",
      "});",
      "",
    ].join("\n"),
  };
}

test("a passing, coupled tree that never calls the brief's capability still scores the same, and now carries a finding", async () => {
  const files = nodeTree();
  await withTree(files, async (dir) => {
    const withBrief = await scoreRepository(dir, { requirements: "A function `computeFee` returns the fee for an amount." });
    const withoutBrief = await scoreRepository(dir, { requirements: "" });

    // The check must not move any existing verdict. Every gate, the score, the
    // band and the evidence hash are identical with and without a brief.
    assert.deepEqual(
      withBrief.gates.map((g) => [g.id, g.passed, g.detail]),
      withoutBrief.gates.map((g) => [g.id, g.passed, g.detail])
    );
    assert.equal(withBrief.score, withoutBrief.score);
    assert.equal(withBrief.band, withoutBrief.band);
    assert.equal(withBrief.evidenceHash, withoutBrief.evidenceHash);

    // The class this test exists for: every gate green and a score in the pass
    // band, on a tree that never calls what the brief asked for. Where no sandbox
    // is available the run is inconclusive by design, so the band is asserted
    // only when the engine could execute the suite.
    if (withBrief.band === "pass") {
      assert.ok(withBrief.score >= 80, `expected the pass band, got ${withBrief.score}`);
      assert.ok(withBrief.gates.every((g) => g.passed), "every gate should pass on this fixture");
    } else {
      assert.equal(withBrief.band, "inconclusive");
      assert.match(withBrief.inconclusiveReason ?? "", /bubblewrap/);
    }

    // The coupling measure is satisfied: the suite imports a real sibling file.
    assert.ok(Number(withBrief.metrics.coupled_test_files) >= 1);
    assert.equal(withBrief.briefReview?.status, "checked");
    assert.equal(withBrief.briefReview?.capability?.name, "computeFee");

    const finding = withBrief.briefReview?.findings[0];
    assert.ok(finding, "the tree defines computeFee and never calls it: a finding is required");
    assert.equal(finding.rule, "criteria/v0/uncalled");
    const definitionLine = files["src/fee.js"].split("\n").findIndex((l) => l.includes("function computeFee")) + 1;
    assert.deepEqual(finding.citations, [{ path: "src/fee.js", line_start: definitionLine, line_end: definitionLine }]);
    assert.equal(finding.absence?.side, "call");

    // A brief that names nothing adds no finding, and says so.
    assert.deepEqual(withoutBrief.briefReview?.findings, []);
    assert.equal(withoutBrief.briefReview?.status, "unresolved");
  });
});

test("the same tree with a test that does call the capability produces no finding", async () => {
  const files = nodeTree();
  files["test/fee.test.js"] += `\nimport { computeFee } from "../src/fee.js";\n\ntest("fees", () => {\n  assert.equal(computeFee(500), 1);\n  assert.equal(computeFee(1500), 2);\n  assert.equal(computeFee(2500), 3);\n});\n`;
  await withTree(files, async (dir) => {
    const result = await scoreRepository(dir, { requirements: "A function `computeFee` returns the fee for an amount." });
    assert.equal(result.briefReview?.status, "checked");
    assert.deepEqual(result.briefReview?.findings, []);
  });
});

// ─── the test-file list this review trusts is the engine's ──

test("the review reads the same test-file list the score does", () => {
  assert.equal(isTestFile("test/fee.test.js"), true);
  assert.equal(isTestFile("fee_test.go"), true);
  assert.equal(isTestFile("src/fee.js"), false);
});

// ─── a brief that looks like a real one ─────────────────────
//
// The fixtures above are shaped to one extractor rule at a time. These are the
// shape a client actually writes: prose, a heading, and the names it cares about
// in code spans, in a document that is longer than the sentence the rule was
// tested on.

const REAL_BRIEF = `# Duration parsing

Add a \`parse_duration\` function that turns "1h30m" into an \`Interval\`.
Expose \`format_duration\` for the inverse, \`merge\` to combine overlapping
\`Interval\`s, and \`coverage\` for the fraction of a window that is covered.
`;

test("a realistic brief's code-spanned names are all extracted, in the order the brief wrote them", () => {
  const marked = extractCapabilities(REAL_BRIEF).filter((c) => c.rank === 1).map((c) => c.name);
  assert.deepEqual(marked, ["parse_duration", "Interval", "format_duration", "merge", "Interval", "coverage"]);
  assert.equal(extractCapability(REAL_BRIEF)?.name, "parse_duration");
  assert.equal(extractCapability(REAL_BRIEF)?.kind, "symbol");
});

test("a span written as a call or a scoped path names the identifier a tree defines", () => {
  const call = extractCapability("Add `parse_duration(&str)` as the entry point.");
  assert.equal(call?.name, "parse_duration");
  assert.equal(call?.rank, 1);

  const scoped = extractCapability("Call `Interval::merge` to combine two windows.");
  assert.equal(scoped?.name, "merge");
  assert.equal(scoped?.scope, "Interval");
  assert.equal(scoped?.rank, 1);
});

// ─── what the report says when the brief never arrived ──────

test("a task reference is not a brief, and the report says the brief was never read", async () => {
  const files = { "fee.go": GO_SOURCE, "fee_test.go": GO_TEST_CALLS };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "task 3", filesOf(files), ["fee_test.go"]);
    assert.equal(review.status, "unresolved");
    assert.equal(review.reason, "not_a_brief");
    assert.equal(review.capability, null);
    assert.deepEqual(review.findings, []);
    assert.match(review.note, /not the brief/);
    // The distinction this test exists for: it must not claim the brief was read
    // and found empty when it was never given one.
    assert.doesNotMatch(review.note, /names no resolvable capability/);
  });
});

test("no brief and a brief that names nothing are different outcomes", async () => {
  const files = { "fee.go": GO_SOURCE, "fee_test.go": GO_TEST_CALLS };
  await withTree(files, (dir) => {
    const none = reviewBrief(dir, "", filesOf(files), ["fee_test.go"]);
    const nothing = reviewBrief(dir, "Make the module good.", filesOf(files), ["fee_test.go"]);
    assert.equal(none.reason, "no_brief");
    assert.equal(nothing.reason, "names_nothing");
    assert.notEqual(none.note, nothing.note);
    assert.match(nothing.note, /the brief was read/);
  });
});

test("requireBrief refuses every outcome that compared nothing to the task", async () => {
  const files = nodeTree();
  await withTree(files, async (dir) => {
    // A task reference handed in as a brief: the brief was never read.
    const reference = await scoreRepository(dir, { requirements: "task 3", requireBrief: true });
    assert.equal(reference.band, "inconclusive");
    assert.equal(reference.refusalCode, "brief_unbound");
    assert.equal(reference.verdict, "partial");
    assert.match(reference.inconclusiveReason ?? "", /not the brief/);

    // No brief at all.
    const none = await scoreRepository(dir, { requirements: "", requireBrief: true });
    assert.equal(none.band, "inconclusive");
    assert.equal(none.refusalCode, "brief_unbound");

    // A brief that was read and named nothing resolvable. This one used to be
    // scored: a caller that asked for the brief to be checked got a number for a
    // run in which nothing was compared to the task.
    const named = await scoreRepository(dir, { requirements: "Make it good and ship it.", requireBrief: true });
    assert.equal(named.band, "inconclusive");
    assert.equal(named.refusalCode, "brief_unresolved");
    assert.equal(named.briefReview?.reason, "names_nothing");

    // Without the option, a tree with no brief is still scored on its own gates:
    // the calibration corpus and a bare tree score are not claiming to have
    // checked a task.
    const scored = await scoreRepository(dir, { requirements: "" });
    assert.notEqual(scored.refusalCode, "brief_unbound");
    assert.equal(scored.briefReview?.reason, "no_brief");
  });
});

test("every report says what happened to the brief, so a clean score cannot read as a checked one", async () => {
  const files = nodeTree();
  await withTree(files, async (dir) => {
    const withoutBrief = await scoreRepository(dir, { requirements: "" });
    assert.match(withoutBrief.summary, /Brief: not checked \(no_brief\)/);

    const withBrief = await scoreRepository(dir, { requirements: "A function `computeFee` returns the fee." });
    assert.match(withBrief.summary, /Brief: computeFee is defined at/);
  });
});

// ─── Rust: the tests live in the file they test ─────────────

const RUST_CRATE = `pub struct Interval {
    pub start: u64,
    pub end: u64,
}

impl Interval {
    pub fn merge(&self, other: &Interval) -> Interval {
        Interval { start: self.start.min(other.start), end: self.end.max(other.end) }
    }
}

pub fn parse_duration(text: &str) -> Option<Interval> {
    let _ = text;
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_an_hour() {
        assert!(parse_duration("1h").is_some());
    }
}
`;

test("a Rust crate's function resolves against the file its own tests live in", async () => {
  const files = { "src/lib.rs": RUST_CRATE };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "Add `parse_duration` returning an `Interval`.", filesOf(files), ["src/lib.rs"]);
    assert.equal(review.reason, "checked");
    assert.equal(review.capability?.name, "parse_duration");
    assert.deepEqual(review.findings, []);
    const line = RUST_CRATE.split("\n").findIndex((l) => l.includes("pub fn parse_duration")) + 1;
    assert.equal(review.note, `parse_duration is defined at src/lib.rs:${line} and called from src/lib.rs:${RUST_CRATE.split("\n").findIndex((l) => l.includes('parse_duration("1h")')) + 1}`);
  });
});

test("a type the brief names resolves to its struct, and a test that calls an associated function exercises it", async () => {
  const files = {
    "src/lib.rs": RUST_CRATE,
    "tests/interval.rs": `use durationkit::Interval;\n\n#[test]\nfn merges() {\n    let a = Interval::new(0, 1);\n    let b = Interval::new(1, 2);\n    assert_eq!(a.merge(&b).end, 2);\n}\n`,
  };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "Return an `Interval` from the parser.", filesOf(files), ["src/lib.rs", "tests/interval.rs"]);
    assert.equal(review.reason, "checked");
    assert.equal(review.capability?.name, "Interval");
    assert.deepEqual(review.findings, []);
  });
});

// ─── a scoped span is one capability, not its last segment ──
//
// `Interval::merge` is not `merge`. Reducing the span to its last segment let a
// tree that has never heard of `Interval` satisfy the criterion with any object
// that happens to own a `merge`, and reported the absence of a symbol the brief
// never named. Both directions are pinned here.

test("a scoped span does not resolve to a method on some other type", async () => {
  const files = {
    "src/cache.js": `export class Cache {\n  merge(other) {\n    this.items = [...this.items, ...other.items];\n    return this;\n  }\n}\n`,
    "test/cache.test.js": `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { Cache } from "../src/cache.js";\n\ntest("merges", () => {\n  const a = new Cache();\n  const b = new Cache();\n  assert.equal(a.merge(b), a);\n});\n`,
  };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "Add `Interval::merge` to combine two intervals.", filesOf(files), ["test/cache.test.js"]);
    assert.equal(review.reason, "checked");
    assert.equal(review.capability?.name, "merge");
    assert.equal(review.capability?.scope, "Interval");
    // The tree has no Interval, so the criterion cannot pass on Cache.merge.
    assert.equal(review.findings.length, 1);
    assert.match(review.findings[0].message, /Interval::merge/);
    // Absent, not "called but undefined": the call at test/cache.test.js is a
    // merge on a Cache, and a receiver this check cannot type is not evidence.
    assert.equal(review.findings[0].rule, "criteria/v0/absent");
    assert.equal(review.findings[0].citations.length, 0);
  });
});

test("a scoped span's absence is reported under the name the brief used", async () => {
  const files = {
    "src/parse.js": `export function parse(text) {\n  return { value: text };\n}\n`,
    "test/parse.test.js": `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { parse } from "../src/parse.js";\n\ntest("parses", () => {\n  assert.equal(parse("x").value, "x");\n});\n`,
  };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "Return a `Vec::new` from the parser.", filesOf(files), ["test/parse.test.js"]);
    assert.equal(review.reason, "checked");
    assert.equal(review.capability?.name, "new");
    assert.equal(review.capability?.scope, "Vec");
    assert.equal(review.findings.length, 1);
    assert.match(review.findings[0].message, /Vec::new/);
    assert.equal(review.findings[0].rule, "criteria/v0/absent");
  });
});

// ─── a helper under #[cfg(test)] is the suite's, not the deliverable's ──

const RUST_TEST_ONLY_HELPER = `pub fn real_work() -> u32 {
    1
}

#[cfg(test)]
mod tests {
    fn parse_duration(text: &str) -> u32 {
        text.len() as u32
    }

    #[test]
    fn parses() {
        assert!(parse_duration("1h") > 0);
    }
}
`;

test("a function defined only under #[cfg(test)] is not the deliverable's implementation", async () => {
  const files = { "src/lib.rs": RUST_TEST_ONLY_HELPER };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "Add `parse_duration`.", filesOf(files), ["src/lib.rs"]);
    assert.equal(review.reason, "checked");
    assert.equal(review.capability?.name, "parse_duration");
    assert.equal(review.findings.length, 1);
    assert.equal(review.findings[0].rule, "criteria/v0/undefined");
    const callLine = RUST_TEST_ONLY_HELPER.split("\n").findIndex((l) => l.includes('parse_duration("1h")')) + 1;
    assert.deepEqual(review.findings[0].citations, [{ path: "src/lib.rs", line_start: callLine, line_end: callLine }]);
  });
});

test("the same function defined outside the attribute still resolves", async () => {
  const source = `pub fn parse_duration(text: &str) -> u32 {\n    text.len() as u32\n}\n\n#[cfg(test)]\nmod tests {\n    use super::*;\n\n    #[test]\n    fn parses() {\n        assert!(parse_duration("1h") > 0);\n    }\n}\n`;
  const files = { "src/lib.rs": source };
  await withTree(files, (dir) => {
    const review = reviewBrief(dir, "Add `parse_duration`.", filesOf(files), ["src/lib.rs"]);
    assert.equal(review.reason, "checked");
    assert.deepEqual(review.findings, []);
    assert.match(review.note, /defined at src\/lib\.rs:1 /);
  });
});
