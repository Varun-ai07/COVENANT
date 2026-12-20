/**
 * The escape hatch: a deliverable that brings its own runner.
 *
 * A project whose suite runs under a runner the verifier does not recognise — a
 * wrapper script, ava, bun, a shell suite — emits no events on the verifier's
 * pipe, and fail-closed refuses it. That is the safe direction but it makes an
 * honest project impossible to score, so a tree may declare how its evidence is
 * produced in `covenant.evidence.json` at its root:
 *
 *   { "schema": "covenant.evidence.v1",
 *     "command": ["node", "./scripts/run-suite.mjs"],
 *     "claims": ["test/math.test.mjs::adds two numbers"] }
 *
 * The declaration chooses the channel and nothing else. The verifier runs the
 * command itself, opens the pipe itself, holds the token itself, and reads the
 * result from its own tally. Five conditions refuse a declaration, each with a
 * reason that names the condition:
 *
 *   1. declaration_invalid      the declaration is malformed, or it carries a
 *                               result of its own (result, score, status, pass)
 *   2. declaration_silent       the command emitted no events on our pipe
 *   3. declaration_foreign_ids  an emitted id names a file the tree does not have
 *   4. declaration_missing_file a claimed id names a file that is not there
 *   5. declaration_contradicts  the declaration says pass and the tally says no
 */

/**
 * The declaration lives at the repository root, as one named file.
 *
 * It used to be .covenant/evidence.json, and the tree gate refuses .covenant
 * outright: those paths can carry a prebuilt artefact or a fake tool, and a
 * directory exception - even one narrowed to a single filename - tells every
 * later contributor that the directory is a place to put things. One named file
 * at the root is an exception of exactly one path, and it is visible in a diff.
 * .covenant stays refused, and a tree that ships it still fails.
 */
export const DECLARATION_PATH = "covenant.evidence.json";

export interface EvidenceDeclaration {
  schema: "covenant.evidence.v1";
  command: string[];
  claims: string[];
}

/** Keys a declaration may not carry: the result is the verifier's to decide. */
const FORBIDDEN_KEYS = ["result", "score", "status", "passed", "pass", "verdict", "exitCode", "ok"];

export type DeclarationParse =
  | { ok: true; declaration: EvidenceDeclaration }
  | { ok: false; condition: "declaration_invalid"; reason: string };

export function parseDeclaration(raw: string): DeclarationParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, condition: "declaration_invalid", reason: "the declaration is not JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, condition: "declaration_invalid", reason: "the declaration is not an object" };
  }
  const obj = parsed as Record<string, unknown>;
  const forbidden = FORBIDDEN_KEYS.filter((k) => k in obj);
  if (forbidden.length) {
    return {
      ok: false,
      condition: "declaration_invalid",
      reason: `the declaration carries ${forbidden.join(", ")}; a declaration chooses how evidence is produced, never what it says`,
    };
  }
  if (obj.schema !== "covenant.evidence.v1") {
    return { ok: false, condition: "declaration_invalid", reason: `unknown schema ${JSON.stringify(obj.schema ?? null)}` };
  }
  const command = obj.command;
  if (!Array.isArray(command) || command.length === 0 || command.some((c) => typeof c !== "string" || !c)) {
    return { ok: false, condition: "declaration_invalid", reason: "command must be a non-empty array of strings" };
  }
  if (command.length > 32) {
    return { ok: false, condition: "declaration_invalid", reason: "command has more than 32 arguments" };
  }
  const claims = obj.claims ?? [];
  if (!Array.isArray(claims) || claims.some((c) => typeof c !== "string")) {
    return { ok: false, condition: "declaration_invalid", reason: "claims must be an array of strings" };
  }
  return { ok: true, declaration: { schema: "covenant.evidence.v1", command: command as string[], claims: claims as string[] } };
}

/** The file an id names, before the `::` that separates it from the test name. */
export function fileOf(id: string): string {
  const at = id.indexOf("::");
  return (at === -1 ? id : id.slice(0, at)).replace(/^\.\//, "");
}

export interface Tally {
  cases: Array<{ id: string; status: "pass" | "fail" | "skip" }>;
  executed: number;
  failed: number;
}

export type HatchDecision =
  | { ok: true; executed: number; failed: number; cases: number }
  | { ok: false; condition: string; reason: string };

/**
 * Apply the conditions to what actually happened. `listing` is the set of test
 * files the tree has, `exists` answers whether a path is a file in the tree.
 */
export function judgeDeclaredEvidence(args: {
  declaration: EvidenceDeclaration;
  tally: Tally;
  exitOk: boolean;
  listing: Set<string>;
  exists: (path: string) => boolean;
}): HatchDecision {
  const { declaration, tally, exitOk, listing, exists } = args;

  if (tally.cases.length === 0) {
    return {
      ok: false,
      condition: "declaration_silent",
      reason: "the declared command emitted no evidence events on the verifier's pipe, so nothing was executed that the verifier can see",
    };
  }

  for (const c of tally.cases) {
    const file = fileOf(c.id);
    if (!listing.has(file)) {
      return {
        ok: false,
        condition: "declaration_foreign_ids",
        reason: `the run reported "${c.id}", and ${file} is not a test file this tree has`,
      };
    }
  }

  for (const claim of declaration.claims) {
    const file = fileOf(claim);
    if (!exists(file)) {
      return {
        ok: false,
        condition: "declaration_missing_file",
        reason: `the declaration claims "${claim}", and ${file} does not exist in the tree`,
      };
    }
  }

  if (!exitOk || tally.failed > 0 || tally.executed === 0) {
    return {
      ok: false,
      condition: "declaration_contradicts",
      reason: exitOk
        ? `${tally.failed} of ${tally.executed} executed tests failed; the declaration does not change that`
        : "the declared command exited non-zero; the declaration does not change that",
    };
  }

  return { ok: true, executed: tally.executed, failed: tally.failed, cases: tally.cases.length };
}
