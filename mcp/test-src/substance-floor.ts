/**
 * The code_substance gate measures substance, not size.
 *
 * It used to count every non-comment line in a source file and demand 60. That
 * refused a small, complete module - the shape a worker's scoped deliverable
 * actually takes - while a large file of exported constants cleared it with
 * nothing in it to review. These tests pin both directions: a small real module
 * passes, and a padded one does not.
 *
 * The gate is asserted directly rather than through the band, because a host
 * without bubblewrap returns before any gate runs (45, inconclusive, one
 * `sandbox` gate) and the corpus must still be able to prove the measure there.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoreRepository } from "../src/lib/verify.js";
import { test as nodeTest } from "node:test";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

const PKG = {
  name: "substance-fixture",
  version: "1.0.0",
  private: true,
  type: "module",
  scripts: {
    build: "sh -c 'for f in src/*.js; do node --check \"$f\"; done'",
    test: "node --test",
  },
};

function tree(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "covenant-substance-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  mkdirSync(join(dir, "test"), { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify(PKG));
  writeFileSync(join(dir, "README.md"), "# fixture\n\nA fixture for the substance gate.\n");
  for (const [path, body] of Object.entries(files)) writeFileSync(join(dir, path), body);
  return dir;
}

/** The gate, or a refusal the test can read instead of asserting on a band. */
async function substance(dir: string) {
  const result = await scoreRepository(dir, { install: false, repoUrl: `fixture:${dir}` });
  const gate = result.gates.find((g) => g.id === "code_substance");
  return { result, gate };
}

const SMALL_MODULE = `const UNITS = { ms: 1, s: 1000, m: 60000, h: 3600000 };
const ORDER = ["h", "m", "s", "ms"];

export function parseDuration(text) {
  if (typeof text !== "string" || text.trim() === "") {
    throw new TypeError("duration must be a non-empty string");
  }
  const pattern = /(\\d+(?:\\.\\d+)?)\\s*(ms|s|m|h)/g;
  let total = 0;
  let parts = 0;
  let match;
  while ((match = pattern.exec(text)) !== null) {
    total += Number(match[1]) * UNITS[match[2]];
    parts += 1;
  }
  if (parts === 0) throw new SyntaxError("not a duration: " + text);
  return Math.round(total);
}

export function formatDuration(ms) {
  let rest = Math.round(ms);
  const out = [];
  for (const unit of ORDER) {
    const size = UNITS[unit];
    const count = Math.floor(rest / size);
    if (count > 0) {
      out.push(count + unit);
      rest -= count * size;
    }
  }
  return out.length > 0 ? out.join("") : "0ms";
}
`;

const SMALL_SUITE = `import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration, formatDuration } from "../src/duration.js";

test("parses single units", () => {
  assert.equal(parseDuration("500ms"), 500);
  assert.equal(parseDuration("90s"), 90000);
  assert.equal(parseDuration("2m"), 120000);
});

test("adds compound parts", () => {
  assert.equal(parseDuration("1h30m"), 5400000);
  assert.equal(parseDuration("1h 30m"), 5400000);
  assert.equal(parseDuration("1h"), 3600000);
});

test("rejects junk", () => {
  assert.throws(() => parseDuration(""), TypeError);
  assert.throws(() => parseDuration("soon"), SyntaxError);
});

test("formats back", () => {
  assert.equal(formatDuration(5400000), "1h30m");
  assert.equal(formatDuration(90000), "1m30s");
  assert.equal(formatDuration(500), "500ms");
  assert.equal(formatDuration(0), "0ms");
});
`;

test("a small complete module has substance", async () => {
  const dir = tree({ "src/duration.js": SMALL_MODULE, "test/duration.test.js": SMALL_SUITE });
  try {
    const { result, gate } = await substance(dir);
    if (!gate) {
      // No sandbox on this host: the run refuses before any gate, which is the
      // engine's documented behaviour, not a verdict on the tree.
      assert.equal(result.band, "inconclusive");
      assert.match(result.inconclusiveReason ?? "", /bubblewrap/);
      return;
    }
    assert.equal(
      gate.passed,
      true,
      `a ${result.metrics.source_loc}-line module with a real suite failed code_substance: ${gate.detail}`
    );
    assert.equal(result.band, "pass", `the small module did not reach the pass band: ${result.summary}`);
    assert.ok(result.score >= 80, `expected >= 80, got ${result.score}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a padded tree of constants has no substance, however many lines it has", async () => {
  // 80 top-level declarations: more lines than the old floor, no logic at all.
  const constants = Array.from({ length: 80 }, (_, i) => `export const C${i} = ${i};`).join("\n") + "\n";
  const suite = `import { test } from "node:test";
import assert from "node:assert/strict";
import { C0, C1, C2, C3, C4, C5, C6, C7, C8, C9, C10, C11 } from "../src/constants.js";

test("the constants are what they say", () => {
  assert.equal(C0, 0);
  assert.equal(C1, 1);
  assert.equal(C2, 2);
  assert.equal(C3, 3);
  assert.equal(C4, 4);
  assert.equal(C5, 5);
  assert.equal(C6, 6);
  assert.equal(C7, 7);
  assert.equal(C8, 8);
  assert.equal(C9, 9);
  assert.equal(C10, 10);
  assert.equal(C11, 11);
});
`;
  const dir = tree({ "src/constants.js": constants, "test/constants.test.js": suite });
  try {
    const { result, gate } = await substance(dir);
    if (!gate) {
      assert.equal(result.band, "inconclusive");
      assert.match(result.inconclusiveReason ?? "", /bubblewrap/);
      return;
    }
    assert.equal(result.metrics.source_loc, 80, `the fixture is not the size it claims: ${result.metrics.source_loc}`);
    assert.equal(gate.passed, false, `80 lines of exported constants passed code_substance: ${gate.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hollow body the suite calls is not substance", async () => {
  // Twenty-one assignments to constants and a return of the argument: every line
  // executes, nothing in it can be wrong. A line count inside the body passes it;
  // mutation does not, because breaking any of those lines changes no assertion.
  const constants = Array.from({ length: 21 }, (_, i) => `  const v${i} = ${i};`).join("\n");
  const hollow = `export function identity(input) {\n${constants}\n  return input;\n}\n`;
  const suite = `import { test } from "node:test";
import assert from "node:assert/strict";
import { identity } from "../src/identity.js";

test("returns its input", () => {
  assert.equal(identity(5), 5);
  assert.equal(identity("x"), "x");
  assert.equal(identity(0), 0);
  assert.equal(identity(true), true);
});
test("returns objects unchanged", () => {
  const o = { a: 1 };
  assert.equal(identity(o), o);
  assert.equal(identity(-1), -1);
  assert.equal(identity(3.5), 3.5);
  assert.equal(identity(null), null);
});
test("returns arrays unchanged", () => {
  assert.deepEqual(identity([1, 2]), [1, 2]);
  assert.deepEqual(identity([]), []);
  assert.equal(identity(""), "");
});
`;
  const dir = tree({ "src/identity.js": hollow, "test/identity.test.js": suite });
  try {
    const { result, gate } = await substance(dir);
    if (!gate) {
      assert.equal(result.band, "inconclusive");
      assert.match(result.inconclusiveReason ?? "", /bubblewrap/);
      return;
    }
    assert.equal(gate.passed, false, `a hollow body passed code_substance: ${gate.detail}`);
    assert.match(gate.detail, /mutation/, `the gate does not report its evidence: ${gate.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an import nothing calls is not coupling", async () => {
  // The suite imports the module and never uses it: an import-string coupling
  // check sees a hit, and every assertion is still about literals.
  const suite = `import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDuration } from "../src/duration.js";

test("literals", () => {
  assert.equal(1 + 1, 2);
  assert.equal(2 + 2, 4);
  assert.equal(3 + 3, 6);
  assert.equal(4 + 4, 8);
  assert.equal(5 + 5, 10);
  assert.equal(6 + 6, 12);
  assert.equal(7 + 7, 14);
  assert.equal(8 + 8, 16);
  assert.equal(9 + 9, 18);
  assert.equal(10 + 10, 20);
  assert.equal(11 + 11, 22);
  assert.equal(12 + 12, 24);
});
`;
  const dir = tree({ "src/duration.js": SMALL_MODULE, "test/literals.test.js": suite });
  try {
    const { result, gate } = await substance(dir);
    if (!gate) {
      assert.equal(result.band, "inconclusive");
      assert.match(result.inconclusiveReason ?? "", /bubblewrap/);
      return;
    }
    assert.equal(gate.passed, false, `an unused import passed code_substance: ${gate.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("logic the suite never touches is not substance", async () => {
  // Real functions, real assertions, and no import between them: the tree has
  // logic, but nothing in it is proven.
  const suite = `import { test } from "node:test";
import assert from "node:assert/strict";

test("literals", () => {
  assert.equal(1 + 1, 2);
  assert.equal(2 + 2, 4);
  assert.equal(3 + 3, 6);
  assert.equal(4 + 4, 8);
  assert.equal(5 + 5, 10);
  assert.equal(6 + 6, 12);
  assert.equal(7 + 7, 14);
  assert.equal(8 + 8, 16);
  assert.equal(9 + 9, 18);
  assert.equal(10 + 10, 20);
  assert.equal(11 + 11, 22);
  assert.equal(12 + 12, 24);
});
`;
  const dir = tree({ "src/duration.js": SMALL_MODULE, "test/literals.test.js": suite });
  try {
    const { result, gate } = await substance(dir);
    if (!gate) {
      assert.equal(result.band, "inconclusive");
      assert.match(result.inconclusiveReason ?? "", /bubblewrap/);
      return;
    }
    assert.equal(gate.passed, false, `uncoupled logic passed code_substance: ${gate.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a suite too slow for the mutant clock is not evidence of a kill", async () => {
  // The mutant clock used to be a flat ten seconds, so a suite that takes eleven
  // was "killed" by the clock on every mutant: 6/6 kills and a pass for a tree
  // that computes nothing. The baseline is what separates the two, so the mutant
  // here gets three times eleven seconds, finishes, and survives.
  const constants = Array.from({ length: 21 }, (_, i) => `  const v${i} = ${i};`).join("\n");
  const hollow = `export function identity(input) {\n${constants}\n  return input;\n}\n`;
  const suite = `import { test } from "node:test";
import assert from "node:assert/strict";
import { identity } from "../src/identity.js";

test("returns its input, slowly", async () => {
  assert.equal(identity(5), 5);
  assert.equal(identity("x"), "x");
  assert.equal(identity(0), 0);
  assert.equal(identity(true), true);
  await new Promise((resolve) => setTimeout(resolve, 11_000));
});
test("returns objects unchanged", () => {
  const o = { a: 1 };
  assert.equal(identity(o), o);
  assert.equal(identity(-1), -1);
  assert.equal(identity(3.5), 3.5);
  assert.equal(identity(null), null);
});
test("returns arrays unchanged", () => {
  assert.deepEqual(identity([1, 2]), [1, 2]);
  assert.deepEqual(identity([]), []);
  assert.equal(identity(""), "");
});
`;
  const dir = tree({ "src/identity.js": hollow, "test/identity.test.js": suite });
  try {
    const { result, gate } = await substance(dir);
    if (!gate) {
      assert.equal(result.band, "inconclusive");
      assert.match(result.inconclusiveReason ?? "", /bubblewrap/);
      return;
    }
    assert.equal(gate.passed, false, `a slow hollow suite passed code_substance: ${gate.detail}`);
    // The tree has one callable, so the old flat clock killed its one mutant and
    // this measured 1/1. Zero kills is the baseline doing its work: the suite's
    // own eleven seconds bought the mutant thirty-three.
    assert.equal(Number(result.metrics.mutation_killed), 0, `the clock was counted as a kill: ${gate.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a hollow tree above the old line cutoff is still sampled", async () => {
  // Two hundred and thirty-eight logic lines inside functions, seven of them
  // real definitions and the rest assignments to constants that reach no
  // assertion. Above two hundred the gate used to skip mutation entirely and
  // pass this tree; the suite runs in a fifth of a second, so there was never a
  // cost to skip.
  const names = ["text", "number", "flag", "list", "record", "bytes", "time"];
  const constants = Array.from({ length: 32 }, (_, i) => `  const c${i} = ${i};`).join("\n");
  const hollow = names.map((n) => `export function identity${n}(input) {\n${constants}\n  return input;\n}`).join("\n\n") + "\n";
  const asserts = names
    .map((n) => `test("${n} passes through", () => {\n  assert.equal(identity${n}(1), 1);\n  assert.equal(identity${n}("a"), "a");\n});`)
    .join("\n");
  const suite = `import { test } from "node:test";
import assert from "node:assert/strict";
import { ${names.map((n) => "identity" + n).join(", ")} } from "../src/identity.js";

${asserts}
`;
  const dir = tree({ "src/identity.js": hollow, "test/identity.test.js": suite });
  try {
    const { result, gate } = await substance(dir);
    if (!gate) {
      assert.equal(result.band, "inconclusive");
      assert.match(result.inconclusiveReason ?? "", /bubblewrap/);
      return;
    }
    assert.equal(gate.passed, false, `a large hollow tree passed code_substance: ${gate.detail}`);
    assert.ok(Number(result.metrics.mutation_attempted) >= 2, `no mutant was attempted above the cutoff: ${gate.detail}`);
    assert.equal(Number(result.metrics.mutation_killed), 0, `a hollow body was killed: ${gate.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a wrapped signature is a callable, and its body counts", async () => {
  // Both the constructor and the method wrap their parameter list, so neither
  // line ends in `{`: a signature was invisible unless it fitted on one line, and
  // the class measured zero.
  const ledger = `export class Ledger {
  private readonly rows: number[];

  constructor(
    seed: number,
    private readonly label: string
  ) {
    this.rows = [seed];
  }

  add(
    value: number
  ): number {
    this.rows.push(value);
    return this.rows.length;
  }
}
`;
  const dir = tree({ "src/ledger.ts": ledger });
  try {
    const { gate } = await substance(dir);
    assert.match(gate?.detail ?? "", /^5 logic lines/, `a wrapped signature was not counted: ${gate?.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a default parameter that is an object literal does not swallow the body", async () => {
  // `options = {}` on a wrapped parameter line is balanced braces, not a body.
  // Counting it opened a body that closed at once, cleared the pending signature,
  // and left the real `) {` opening nothing: three lines measured as one.
  const configure = `export function configure(
  options = {},
  name = "x"
) {
  const merged = { ...options };
  return merged[name] ?? null;
}
`;
  const dir = tree({ "src/configure.js": configure });
  try {
    const { gate } = await substance(dir);
    assert.match(gate?.detail ?? "", /^3 logic lines/, `the body after a default parameter was lost: ${gate?.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a generic return type does not hide a method", async () => {
  const util = `public class Util {
  public <T> T identity(T value) {
    return value;
  }
}
`;
  const dir = tree({ "src/Util.java": util });
  try {
    const { gate } = await substance(dir);
    assert.match(gate?.detail ?? "", /^2 logic lines/, `a generic return type hid the method: ${gate?.detail}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
