/**
 * Check protocol shared by every proof section.
 *
 * Each section prints one line per assertion:
 *   PASS<TAB>name<TAB>expected=...<TAB>actual=...
 *   FAIL<TAB>name<TAB>expected=...<TAB>actual=...
 * plus an OBSERVE line for facts that are recorded but not asserted, and a final
 * RESULT line the runner parses. A section exits non-zero when any check failed,
 * so a broken product fails the run instead of being skipped.
 */

const results = [];

function clean(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function emit(status, name, expected, actual) {
  const ok = status === "PASS";
  results.push({ name, ok, expected: clean(expected), actual: clean(actual) });
  console.log(`${status}\t${clean(name)}\texpected=${clean(expected)}\tactual=${clean(actual)}`);
}

export function pass(name, expected, actual) {
  emit("PASS", name, expected, actual);
}

export function fail(name, expected, actual) {
  emit("FAIL", name, expected, actual);
}

export function check(name, ok, expected, actual) {
  emit(ok ? "PASS" : "FAIL", name, expected, actual);
}

/** Record a fact without asserting anything about it. */
export function observe(text) {
  console.log(`OBSERVE\t${clean(text)}`);
}

export function sectionName() {
  return process.env.PROOF_SECTION || "unnamed section";
}

export function finish() {
  const failed = results.filter((r) => !r.ok).length;
  console.log(
    `RESULT\t${JSON.stringify({ section: sectionName(), total: results.length, failed })}`
  );
  process.exit(failed === 0 ? 0 : 1);
}

/** Run an async body and turn an unexpected throw into a failed check. */
export async function runSection(name, body) {
  process.env.PROOF_SECTION = name;
  try {
    await body();
  } catch (e) {
    fail("section ran to completion", "no unexpected exception", `${e && e.message}`.slice(0, 500));
  }
  finish();
}
