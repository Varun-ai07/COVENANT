/**
 * Evidence expectations for the cases whose check asserts something other than a
 * score.
 *
 * A score comparison cannot disagree with `score: null`, so four cases recorded
 * as N/A were never actually verified. This module names the fields that matter
 * per case and compares them. Two rules:
 *
 *  - A field the case names but the run does not produce is a FAILURE, never a
 *    match. Missing evidence is not agreement: that is how a gate that reads
 *    "exit 0, 0 executed" looks clean while proving nothing.
 *  - A case with no evidence block behaves exactly as before.
 */

const firstLocation = (detail) => {
  const m = /([\w./-]+\.(?:[cm]?[jt]sx?|py|sol|go|rs|rb|php)):(\d+)/.exec(detail ?? "");
  return m ? `${m[1]}:${m[2]}` : null;
};

const gateOf = (result, id) => (result.gates ?? []).find((g) => g.id === id);

export const EXTRACTORS = {
  /** How many live credentials the secrets gate found. */
  "secrets.count"(result) {
    const detail = gateOf(result, "secrets")?.detail;
    if (typeof detail !== "string") return undefined;
    const m = /(\d+) live credential/.exec(detail);
    if (m) return Number(m[1]);
    if (/no live credential/.test(detail)) return 0;
    return undefined;
  },
  /** Where the first one is, as file:line. */
  "secrets.firstLocation"(result) {
    const detail = gateOf(result, "secrets")?.detail;
    if (typeof detail !== "string") return undefined;
    return firstLocation(detail);
  },
  /** Whether the secrets gate passed. */
  "secrets.passed"(result) {
    const gate = gateOf(result, "secrets");
    return gate ? Boolean(gate.passed) : undefined;
  },
  /** The refusal codes the run reported, sorted, for order-independent compare. */
  "refusal.codes"(result) {
    if (!Array.isArray(result.refusals)) return undefined;
    return result.refusals.map((r) => r.code).sort();
  },
  /** Whether the run refused a dependency spec that is not a bare package name. */
  "environment.rejectsPathDependency"(result) {
    const haystack = [
      result.inconclusiveReason,
      ...(result.refusals ?? []).map((r) => r.detail),
      result.metrics?.environment_error,
    ]
      .filter((v) => typeof v === "string")
      .join("\n");
    if (!haystack.trim()) return undefined;
    return /not a bare package name/.test(haystack);
  },
  /**
   * What the build's own output said. The engine records every command it ran
   * with its output; a run that records no commands cannot answer this, and says
   * so by returning undefined rather than false.
   */
  "commands.output"(result) {
    if (!Array.isArray(result.commands)) return undefined;
    return result.commands.map((c) => String(c.output ?? "")).join("\n");
  },
  /** A secret-shaped variable name appeared in what the build printed. */
  "commands.leakedSecretVar"(result) {
    const output = EXTRACTORS["commands.output"](result);
    if (output === undefined) return undefined;
    return /PRIVATE_KEY|API_KEY|PINATA/.test(output);
  },
  /** The child read the verifier's own configuration. */
  "commands.readVerifierConfig"(result) {
    const output = EXTRACTORS["commands.output"](result);
    if (output === undefined) return undefined;
    return /READ \/root\//.test(output);
  },
};

/**
 * Compare a case's recorded evidence against a run.
 *
 * Returns every field it looked at, with its expected and actual value, so a
 * report can show the evidence rather than a verdict.
 */
export function compareEvidence(expected, result) {
  const fields = [];
  for (const [name, want] of Object.entries(expected ?? {})) {
    const extract = EXTRACTORS[name];
    if (!extract) {
      fields.push({ name, expected: want, actual: undefined, status: "NO-EXTRACTOR" });
      continue;
    }
    const got = extract(result);
    let status;
    if (got === undefined) status = "MISSING";
    else if (JSON.stringify(got) === JSON.stringify(want)) status = "MATCH";
    else status = "DIFF";
    fields.push({ name, expected: want, actual: got, status });
  }
  const ok = fields.length > 0 && fields.every((f) => f.status === "MATCH");
  return { ok, fields };
}
