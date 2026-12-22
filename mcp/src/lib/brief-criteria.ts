/**
 * Acceptance criteria, v0: one capability, one symbol, one edge.
 *
 * The engine scores a tree and never reads the brief. `requirements` arrives as
 * a string and is echoed into the summary, so a repository that implements
 * nothing the client asked for scores exactly like one that implements it. This
 * module is the first step of the answer to that: it takes the brief's text,
 * finds one capability it names, and asks the tree whether that capability is
 * defined and whether any test calls it.
 *
 * The slice is deliberately narrow:
 *
 *   - ONE criterion, extracted from the brief text.
 *   - ONE symbol: a function name, an endpoint path, or a CLI verb.
 *   - ONE edge: a definition somewhere in the non-test source, and at least one
 *     call from a test file.
 *
 * It emits a finding only when the edge is broken, and the finding cites the
 * file:line it resolved or names the side that is missing. Two runs over the
 * same tree and the same brief produce the same finding, with the same id and
 * the same lines, because every input is a sorted walk and every pattern is
 * linear.
 *
 * ## How a capability is extracted from the brief
 *
 * This is the part with judgement in it, so it is written down here rather than
 * buried in a regex. The brief is prose, and prose is written by a client, not
 * by a compiler. Extraction is therefore a ranked search: every candidate is
 * scored by how strongly the brief itself marks it as code, and the strongest
 * candidate wins. Ties break on position, so the answer is stable.
 *
 * The ranks, strongest first:
 *
 *   1. a code span the brief marked itself: `compute_fee`, or a quoted token
 *      that has a code shape (`snake_case`, `camelCase`, a path, a call).
 *   2. an HTTP method with a path: "GET /api/fee".
 *   3. a bare path: "/api/fee".
 *   4. a call shape: "compute_fee(amount)".
 *   5. a noun cue followed by a name: "the function compute_fee", "a CLI verb
 *      `fee`", "the endpoint /fee".
 *   6. a bare code-shaped token: `compute_fee`, `computeFee`.
 *
 * A candidate is rejected when it is an English word, too short or too long to
 * be an identifier, a URL or a file name, or one of the nouns the cue rank uses
 * ("function", "endpoint", "command"). If nothing survives, the module emits
 * nothing and says why: guessing here is worse than silence, because a wrong
 * capability produces a confident finding about the wrong symbol.
 *
 * ## What the review reports when it cannot check
 *
 * "Found nothing" and "could not read the brief" are different outcomes, and the
 * report keeps them apart: a score that comes back clean is read as a pass on
 * the brief, so an unread brief must never be able to look like one that was
 * read and found wanting nothing.
 *
 *   - `checked`: a capability was resolved and the edge was walked.
 *   - `names_nothing`: the brief was read, and it names no resolvable capability.
 *     There was nothing to check; the tree is scored on its own gates.
 *   - `not_a_brief`: the caller handed in a task reference or a placeholder
 *     instead of the brief. The brief was never read.
 *   - `no_brief`: the caller had no brief to give. The brief was never read.
 *
 * The last two are facts about the handoff, not about the brief, and the note
 * says so in those words. A caller that needs the brief checked (`requireBrief`
 * on `scoreRepository`) turns them into a refusal rather than a pass.
 *
 * The chosen design has one property worth arguing about: it prefers what the
 * brief marked over what the brief said. A brief that backticks the wrong token
 * will be checked against the wrong token. That is accepted for v0, because the
 * alternative (inferring intent from prose) is a judgement this engine cannot
 * make reproducibly, and the design doc's rule is that a claim counts only when
 * it is a machine fact. The report names the extracted capability, so a client
 * who wrote a misleading brief sees what was checked and can say so.
 */

import { createHash } from "crypto";
import { readFileSync, statSync } from "fs";
import { join } from "path";

/** Which kind of thing the brief named. It decides how a definition looks. */
export type CapabilityKind = "symbol" | "path" | "verb";

/**
 * What the review was able to do with the text it was given. Only `checked` and
 * `names_nothing` mean the brief itself was read; `not_a_brief` and `no_brief`
 * mean it never reached this module, and they are never reported as if it had.
 */
export type BriefReason = "checked" | "names_nothing" | "not_a_brief" | "no_brief";

export interface Capability {
  kind: CapabilityKind;
  /** The token as the brief spelled it, normalised to its code form. */
  name: string;
  /**
   * The type the brief attached it to, when it wrote one: `Interval` in
   * `Interval::merge`. A method name alone is not the capability the brief
   * named: `merge` exists on every cache, queue and map in the world, so
   * resolving it without its receiver passes a tree that never had an
   * `Interval`, and reports the absence of a symbol the brief never named.
   */
  scope?: string;
  /** Where in the brief it was found, for the report. 1-based character offset. */
  offset: number;
  /** The rank that selected it, so a reader can see why this token won. */
  rank: number;
}

export interface CriterionCitation {
  path: string;
  line_start: number;
  line_end: number;
}

/**
 * One finding, in the shape docs/verifier-v4-design.md §4 describes, narrowed
 * to what v0 can fill: a static-layer fact with a citation, or a named absence
 * where a citation would be. `id` is a hash over the engine, the rule, the
 * capability and the citations, so it survives a rerun unchanged.
 */
export interface CriterionFinding {
  id: string;
  layer: "static";
  rule: string;
  category: "criteria";
  severity: "major" | "minor";
  confidence: "confirmed";
  citations: CriterionCitation[];
  /** Set when one side of the edge does not exist. A finding with no span. */
  absence?: {
    side: "definition" | "call" | "both";
    detail: string;
  };
  message: string;
}

export interface BriefReview {
  /** "checked" means a capability was resolved and the edge was walked. */
  status: "checked" | "unresolved";
  /** Why. The four cases are not interchangeable; see BriefReason. */
  reason: BriefReason;
  /**
   * One line, always present: what was checked, or why nothing was. This is the
   * log line the caller writes when status is "unresolved".
   */
  note: string;
  capability: Capability | null;
  findings: CriterionFinding[];
}

/** Bumped when a change here could move which capability is chosen or found. */
export const BRIEF_REVIEW_VERSION = "brief-criteria/0.2.0";

// ─── Extraction ──────────────────────────────────────────────

/**
 * Words that are never a capability name. A brief is full of nouns; without
 * this list "the repository builds" would resolve a symbol called "repository".
 */
const NOT_A_NAME = new Set([
  "a", "an", "and", "api", "app", "application", "build", "cli", "code", "command",
  "deliverable", "done", "endpoint", "everything", "feature", "file", "function",
  "it", "method", "module", "must", "nothing", "project", "repository", "requirement",
  "requirements", "route", "repo", "service", "should", "something", "task", "test",
  "tests", "the", "thing", "this", "usage", "user", "verb", "work",
]);

/** Keywords that appear before a parenthesis but are not calls. */
const NOT_A_CALL = new Set([
  "if", "for", "while", "switch", "catch", "return", "function", "await", "typeof",
  "new", "in", "of", "with", "and", "or", "not", "assert", "expect", "require",
]);

const MAX_NAME = 64;

function isCodeShaped(token: string): boolean {
  if (token.length < 2 || token.length > MAX_NAME) return false;
  // snake_case or dotted, camelCase, a path, or a call shape.
  if (token.includes("_")) return true;
  if (token.includes("/")) return true;
  if (/[a-z][A-Z]/.test(token)) return true;
  if (/^[A-Z][a-z]+[A-Z]/.test(token)) return true;
  return false;
}

function acceptableName(token: string): boolean {
  if (!/^[A-Za-z_/][A-Za-z0-9_/.:-]*$/.test(token)) return false;
  if (token.length < 2 || token.length > MAX_NAME) return false;
  if (NOT_A_NAME.has(token.toLowerCase())) return false;
  if (/^https?:/i.test(token)) return false;
  // A file name is not a capability: `verifier.ts`, `setup.py`.
  if (/\.(?:[a-z]{1,4})$/.test(token) && !token.startsWith("/")) return false;
  return true;
}

function normalise(raw: string): string {
  let token = raw.trim();
  // `compute_fee()` -> compute_fee, `compute_fee():` -> compute_fee
  token = token.replace(/\(\)$/, "").replace(/[.,;:]+$/, "");
  return token;
}

/**
 * The identifier a marked span names, when the span is written the way a brief
 * writes it rather than the way the tree stores it. A brief says
 * `parse_duration(&str)` or `Interval::merge`; a tree defines `fn parse_duration`
 * and `fn merge` inside `impl Interval`. Left alone, both spans are rejected as
 * tokens and the capability is invisible, which is the failure this module
 * exists to prevent: not a wrong answer, but no answer.
 *
 * Generic applications are deliberately not unwrapped. `Interval<T>` and
 * `Vec<Interval>` cannot both be reduced by one rule without guessing which of
 * the two names the brief meant, and a guess puts a confident finding about the
 * wrong symbol in front of a client, which is worse than the silence it would
 * replace.
 */
function splitSpan(raw: string): { name: string; scope?: string } {
  let token = raw.trim();
  // `parse_duration(&str)` -> `parse_duration`
  const call = /^([A-Za-z_]\w*(?:::[A-Za-z_]\w*)*)\s*\(/.exec(token);
  if (call) token = call[1];
  // `Interval::merge` keeps both halves: the tree defines the method inside a
  // type, and the type is part of what the brief asked for.
  const parts = token.split("::");
  if (parts.length > 1) return { name: parts[parts.length - 1], scope: parts[parts.length - 2] };
  return { name: token };
}

/** A capability the brief marked itself: the span's code form, not its prose. */
function pushSpan(list: Capability[], kind: CapabilityKind, raw: string, offset: number, rank: number): void {
  const { name, scope } = splitSpan(raw);
  const token = normalise(name);
  if (!acceptableName(token)) return;
  const receiver = scope && acceptableName(scope) ? scope : undefined;
  list.push({ kind, name: token, ...(receiver ? { scope: receiver } : {}), offset, rank });
}

function push(list: Capability[], kind: CapabilityKind, name: string, offset: number, rank: number): void {
  const token = normalise(name);
  if (!acceptableName(token)) return;
  list.push({ kind, name: token, offset, rank });
}

/**
 * Every capability the brief names, ranked. Exported so a test can assert the
 * ranking directly instead of only through a tree.
 */
export function extractCapabilities(brief: string): Capability[] {
  const text = brief ?? "";
  const found: Capability[] = [];

  // Rank 1: a span the brief marked as code. Backticks first, then quotes whose
  // contents have a code shape, so "the fee" is not a capability but `fee` is.
  const backtick = /`([^`\n]{1,80})`/g;
  let m: RegExpExecArray | null;
  while ((m = backtick.exec(text)) !== null) {
    const inner = m[1].trim();
    // `GET /api/fee` carries a method and a path: rank 2 takes the path.
    const withMethod = /^(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/\S+)$/i.exec(inner);
    if (withMethod) push(found, "path", withMethod[1], m.index, 2);
    else pushSpan(found, "symbol", inner, m.index, 1);
  }
  const quoted = /["']([^"'\n]{1,80})["']/g;
  while ((m = quoted.exec(text)) !== null) {
    const inner = m[1].trim();
    if (isCodeShaped(inner)) pushSpan(found, inner.startsWith("/") ? "path" : "symbol", inner, m.index, 1);
  }

  // Rank 2: an HTTP method and a path, unquoted.
  const methodPath = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\s+(\/[A-Za-z0-9._~\-/{}:]+)/gi;
  while ((m = methodPath.exec(text)) !== null) push(found, "path", m[1], m.index, 2);

  // Rank 3: a bare path. The lookbehind keeps it from matching the tail of a URL.
  const barePath = /(?:^|[\s("'[])(\/[A-Za-z][A-Za-z0-9._~\-/{}]*)/g;
  while ((m = barePath.exec(text)) !== null) push(found, "path", m[1], m.index, 3);

  // Rank 4: a call shape.
  const call = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
  while ((m = call.exec(text)) !== null) {
    const name = m[1];
    if (NOT_A_CALL.has(name.toLowerCase())) continue;
    if (!isCodeShaped(name) && !acceptableName(name)) continue;
    push(found, "symbol", name, m.index, 4);
  }

  // Rank 5: a noun cue followed by a name. "the function compute_fee",
  // "a CLI verb `fee`", "the endpoint /fee".
  // The cue only names a capability when the brief says it is one: either the
  // token is code-shaped, or the brief used the word "named"/"called". "Make the
  // module good" is not a capability called `good`, and guessing that it is
  // would put a confident finding about the wrong symbol in front of a client.
  const cue = /\b(?:function|method|endpoint|route|command|subcommand|cli verb|handler|class|module)\s+(named\s+|called\s+)?[`"']?([A-Za-z_/][A-Za-z0-9_/.:-]*)/gi;
  while ((m = cue.exec(text)) !== null) {
    const name = m[2];
    if (!m[1] && !isCodeShaped(name)) continue;
    if (NOT_A_NAME.has(name.toLowerCase())) continue;
    const kind: CapabilityKind = name.startsWith("/") ? "path" : /^(?:command|subcommand|cli verb)$/i.test(m[0].split(/\s+/)[0]) ? "verb" : "symbol";
    // A path is a path whatever rank found it; the pass at the end re-checks.
    pushSpan(found, kind, name, m.index, 5);
  }

  // Rank 6: a bare code-shaped token. Weaker than every mark above, so it only
  // decides when the brief gave no other signal at all.
  const bare = /\b([A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+|[a-z]+[A-Z][A-Za-z0-9]*)\b/g;
  while ((m = bare.exec(text)) !== null) push(found, "symbol", m[1], m.index, 6);

  // A path is always a path, whatever rank found it: `/api/fee` in a call shape
  // is still an endpoint.
  for (const c of found) if (c.name.startsWith("/")) c.kind = "path";

  found.sort((a, b) => (a.rank - b.rank) || (a.offset - b.offset) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return found;
}

/** The one capability this slice checks, or null when the brief names none. */
export function extractCapability(brief: string): Capability | null {
  return extractCapabilities(brief)[0] ?? null;
}

// ─── Resolution ──────────────────────────────────────────────

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readLines(path: string): string[] | null {
  try {
    if (statSync(path).size > 2 * 1024 * 1024) return null;
    return readFileSync(path, "utf-8").split("\n");
  } catch {
    return null;
  }
}

const COMMENT_LINE = /^\s*(?:\/\/|#(?!\s*\[)|<!--|\*|--\s)/;

/** A definition of `name`, per language. Order is fixed, so the first match is. */
function definitionPatterns(name: string): RegExp[] {
  const n = escapeRe(name);
  return [
    // JS/TS
    new RegExp(`^\\s*(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s*\\*?\\s*${n}\\b`),
    new RegExp(`^\\s*(?:export\\s+)?(?:const|let|var)\\s+${n}\\s*(?::[^=]+)?=`),
    new RegExp(`^\\s*(?:export\\s+)?(?:abstract\\s+)?class\\s+${n}\\b`),
    new RegExp(`^\\s*${n}\\s*[:=]\\s*(?:async\\s*)?(?:\\([^)]*\\)|[A-Za-z_]\\w*)\\s*=>`),
    new RegExp(`^\\s*(?:public|private|protected|static|readonly|override|async|\\s)*${n}\\s*[?!]?\\s*\\([^)]*\\)\\s*(?::[^{]+)?\\{`),
    // Python
    new RegExp(`^\\s*(?:async\\s+)?def\\s+${n}\\s*\\(`),
    // Go
    new RegExp(`^\\s*func\\s+(?:\\([^)]*\\)\\s*)?${n}\\s*\\(`),
    // Rust
    new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:async\\s+)?(?:unsafe\\s+)?(?:const\\s+)?fn\\s+${n}\\b`),
    // Rust types. A brief that names a type is naming the struct or the trait,
    // and a tree that defines it there is not missing the capability.
    new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?(?:struct|enum|union|trait)\\s+${n}\\b`),
    new RegExp(`^\\s*(?:pub(?:\\([^)]*\\))?\\s+)?type\\s+${n}\\b`),
    // TS/TSX interfaces and type aliases, for the same reason.
    new RegExp(`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:interface|type)\\s+${n}\\b`),
    // Java/Kotlin/C#. A modifier is required: without one, a line that starts
    // with a call (`if ComputeFee(1000) != 10`) reads as a declaration, which is
    // how a call in a test file was being mistaken for a definition.
    new RegExp(`^\\s*(?:(?:public|private|protected|internal|static|final|abstract|override|open|suspend|virtual|async)\\s+)+[\\w<>\\[\\],\\s]*\\b${n}\\s*\\(`),
    new RegExp(`^\\s*(?:(?:public|private|protected|internal|override|open|suspend)\\s+)*fun\\s+${n}\\s*\\(`),
  ];
}

/** A line that registers or declares an endpoint path. */
const PATH_DEFINITION_CUE = /(?:\.(?:get|post|put|patch|delete|all|use|route|handle)\s*\(|@(?:Get|Post|Put|Patch|Delete|Request)Mapping?\b|HandleFunc\s*\(|Handle\s*\(|add_url_rule\s*\(|@app\.(?:get|post|put|patch|delete)\b|router\.|Route\s*\(|path\s*[:=]|endpoint|url\s*[:=]|uri\s*[:=])/i;

/** A line that calls an endpoint path. */
const PATH_CALL_CUE = /(?:\.(?:get|post|put|patch|delete|request|send|fetch|call)\s*\(|fetch\s*\(|request\s*\(|client\.|supertest|axios|http\.|requests\.|route\s*\(|path\s*[:=]|url\s*[:=]|endpoint)/i;

interface Located {
  path: string;
  line: number;
}

function quoted(name: string): RegExp {
  const n = escapeRe(name);
  return new RegExp(`["'\`]${n}["'\`]`);
}

/** The last line of the braced block that opens at or after `from`, or null. */
function blockEnd(lines: string[], from: number): number | null {
  let depth = 0;
  let started = false;
  for (let j = from; j < lines.length; j++) {
    for (const ch of lines[j]) {
      if (ch === "{") {
        depth++;
        started = true;
      } else if (ch === "}") {
        depth--;
      }
    }
    if (started && depth <= 0) return j;
    // No brace within three lines: a declaration without a body, such as a
    // trait signature or `#[cfg(test)] mod tests;`.
    if (!started && j > from + 2) return null;
  }
  return null;
}

/**
 * The line ranges of every block that declares `scope`: a Rust `impl`, a class,
 * a struct, an interface, an object. A method is a definition of the brief's
 * capability only inside the type the brief named.
 */
function typeBlockRanges(lines: string[], scope: string): Array<[number, number]> {
  const s = escapeRe(scope);
  const opens = new RegExp(
    `^\\s*(?:` +
      `impl(?:<[^>]*>)?\\s+(?:[\\w:<>]+\\s+for\\s+)?${s}\\b` +
      `|(?:export\\s+)?(?:default\\s+)?(?:abstract\\s+)?class\\s+${s}\\b` +
      `|(?:pub(?:\\([^)]*\\))?\\s+)?(?:struct|enum|union|trait)\\s+${s}\\b` +
      `|(?:export\\s+)?(?:declare\\s+)?(?:interface|type)\\s+${s}\\b` +
      `|object\\s+${s}\\b` +
    `)`
  );
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!opens.test(lines[i])) continue;
    const end = blockEnd(lines, i);
    if (end !== null) ranges.push([i, end]);
  }
  return ranges;
}

/**
 * The line ranges a `#[cfg(test)]` attribute covers: the attribute itself and
 * the item it attributes. Rust keeps the suite in the file it tests, and a
 * helper declared under that attribute belongs to the suite, not to the
 * deliverable, so it is not the definition the brief asked for.
 */
function cfgTestRanges(lines: string[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*#\[cfg\(test\)\]/.test(lines[i])) continue;
    const end = blockEnd(lines, i) ?? i;
    ranges.push([i, end]);
    i = end;
  }
  return ranges;
}

function inRanges(ranges: Array<[number, number]>, line: number): boolean {
  return ranges.some(([a, b]) => line >= a && line <= b);
}

/** The first definition in a sorted walk. Deterministic by construction. */
function findDefinition(
  dir: string,
  files: string[],
  capability: Capability,
  inlineTestSources?: Set<string>
): Located | null {
  const patterns = capability.kind === "symbol" ? definitionPatterns(capability.name) : [];
  const literal = quoted(capability.name);
  for (const file of [...files].sort()) {
    const lines = readLines(join(dir, file));
    if (lines === null) continue;
    const testRegions = inlineTestSources?.has(file) ? cfgTestRanges(lines) : [];
    const blocks = capability.scope ? typeBlockRanges(lines, capability.scope) : null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (COMMENT_LINE.test(line)) continue;
      if (inRanges(testRegions, i)) continue;
      // A scoped capability is defined inside the type the brief named, and
      // nowhere else: `merge` in `Cache` is not `Interval::merge`.
      if (blocks !== null && !inRanges(blocks, i)) continue;
      if (capability.kind === "symbol") {
        if (patterns.some((re) => re.test(line))) return { path: file, line: i + 1 };
      } else if (capability.kind === "path") {
        if (PATH_DEFINITION_CUE.test(line) && (line.includes(capability.name) && literal.test(line))) {
          return { path: file, line: i + 1 };
        }
      } else if (literal.test(line) && PATH_DEFINITION_CUE.test(line)) {
        // A CLI verb is defined where a command table or a switch names it.
        return { path: file, line: i + 1 };
      }
    }
  }
  return null;
}

/** The first call from a test file, in a sorted walk. */
function findCall(dir: string, testFiles: string[], capability: Capability): Located | null {
  const n = escapeRe(capability.name);
  // A call, a method, or a use of a type's associated item: `merge(`, `.merge(`,
  // `Interval::merge(`, `Interval::new(`. A type the brief names is exercised by
  // naming it, and a tree whose tests do that is not missing the edge.
  const callShape = new RegExp(`(?:^|[^\\w$.])${n}\\s*\\(|\\.\\s*${n}\\s*\\(|${n}\\s*::`);
  const literal = quoted(capability.name);
  const definitions = capability.kind === "symbol" ? definitionPatterns(capability.name) : [];
  for (const file of [...testFiles].sort()) {
    const lines = readLines(join(dir, file));
    if (lines === null) continue;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (COMMENT_LINE.test(line)) continue;
      if (capability.kind === "symbol") {
        // A helper the test file defines is not the test exercising it.
        if (definitions.some((re) => re.test(line))) continue;
        if (callShape.test(line)) return { path: file, line: i + 1 };
      } else if (capability.kind === "path") {
        if (literal.test(line) && PATH_CALL_CUE.test(line)) return { path: file, line: i + 1 };
      } else if (literal.test(line)) {
        return { path: file, line: i + 1 };
      }
    }
  }
  return null;
}

// ─── Findings ────────────────────────────────────────────────

function findingId(rule: string, capability: Capability, citations: CriterionCitation[]): string {
  const body = [
    BRIEF_REVIEW_VERSION,
    "static",
    rule,
    `${capability.kind}:${capability.name}`,
    ...citations.map((c) => `${c.path}:${c.line_start}`),
  ].join("\u0000");
  return createHash("sha256").update(body).digest("hex");
}

function finding(
  rule: string,
  severity: CriterionFinding["severity"],
  capability: Capability,
  citations: CriterionCitation[],
  message: string,
  absence?: CriterionFinding["absence"]
): CriterionFinding {
  return {
    id: findingId(rule, capability, citations),
    layer: "static",
    rule,
    category: "criteria",
    severity,
    confidence: "confirmed",
    citations,
    ...(absence ? { absence } : {}),
    message,
  };
}

function cite(at: Located): CriterionCitation {
  return { path: at.path, line_start: at.line, line_end: at.line };
}

/**
 * The two strings the tool layer used to hand the verifier in place of a brief:
 * `task ${taskId}` from the auto-verifier and "No specific requirements" from
 * the verify tool. Both arrived as `requirements` and both came back as "the
 * brief names nothing", which is a true statement about the handoff and a false
 * one about the brief. Both callers now pass no brief at all; this stays as a
 * guard, because a caller that fabricates a brief must not be believed.
 */
const TASK_REFERENCE = /^(?:task|job)\s*[:#-]?\s*(?:0x[0-9a-f]+|\d+)$/i;
const NO_REQUIREMENTS = /^no specific requirements\.?$/i;

function isPlaceholder(text: string): boolean {
  return TASK_REFERENCE.test(text) || NO_REQUIREMENTS.test(text);
}

/**
 * Walk the one edge: is the capability the brief names defined in the tree, and
 * does any test file call it?
 *
 * `files` and `testFiles` are the caller's own walk and test-file list, so this
 * review sees exactly the tree the score sees. Passing them in also keeps the
 * module free of the engine's import graph: it depends on nothing but node.
 */
export function reviewBrief(
  dir: string,
  requirements: string | null | undefined,
  files: string[],
  testFiles: string[]
): BriefReview {
  const brief = (requirements ?? "").trim();
  if (!brief) {
    return {
      status: "unresolved",
      reason: "no_brief",
      note: "no brief was available to the verifier, so nothing checked the deliverable against the task",
      capability: null,
      findings: [],
    };
  }
  if (isPlaceholder(brief)) {
    return {
      status: "unresolved",
      reason: "not_a_brief",
      note: `the verifier was handed "${brief}", which is a reference to a task and not the brief, so nothing checked the deliverable against the task`,
      capability: null,
      findings: [],
    };
  }
  const capability = extractCapability(brief);
  if (!capability) {
    return {
      status: "unresolved",
      reason: "names_nothing",
      note:
        "the brief was read and names no resolvable capability (no code span, path, call shape or named symbol), so no criterion was checked",
      capability: null,
      findings: [],
    };
  }

  // A definition is a claim about the deliverable, so the test files are not
  // searched for one: a helper defined in a test is not the capability the
  // brief asked the tree to provide.
  //
  // A file can be both, and in Rust it usually is: the suite lives in the same
  // file as the code, under `#[cfg(test)]`, so the caller lists that file as a
  // test file. Dropping it from the definition search made every Rust crate look
  // like it defined nothing the brief named. Integration tests under `tests/`
  // stay excluded, because a helper defined there is still not the API.
  const testSet = new Set(testFiles);
  const inlineTestSources = new Set(
    testFiles.filter((f) => f.endsWith(".rs") && !/(?:^|\/)tests?\//.test(f))
  );
  const sourceFiles = files.filter((f) => !testSet.has(f) || inlineTestSources.has(f));
  const definition = findDefinition(dir, sourceFiles, capability, inlineTestSources);
  const call = findCall(dir, testFiles, capability);
  const label =
    capability.kind === "path"
      ? `endpoint ${capability.name}`
      : capability.kind === "verb"
      ? `CLI verb ${capability.name}`
      : capability.scope
      ? `${capability.scope}::${capability.name}`
      : capability.name;

  if (definition && call) {
    return {
      status: "checked",
      reason: "checked",
      note: `${label} is defined at ${definition.path}:${definition.line} and called from ${call.path}:${call.line}`,
      capability,
      findings: [],
    };
  }

  if (definition && !call) {
    const at = cite(definition);
    return {
      status: "checked",
      reason: "checked",
      note: `${label} is defined at ${definition.path}:${definition.line} and no test file calls it`,
      capability,
      findings: [
        finding(
          "criteria/v0/uncalled",
          "major",
          capability,
          [at],
          `The brief names ${label}. It is defined at ${definition.path}:${definition.line}, but no test file calls it, so nothing in the suite exercises the capability the task asked for.`,
          { side: "call", detail: `no call to ${label} from any of the ${testFiles.length} test files` }
        ),
      ],
    };
  }

  // A scoped capability with no definition on its type is absent, whether or not
  // some call shape exists: `a.merge(b)` is not evidence that the tree has
  // `Interval::merge`, and a receiver this check cannot type must not turn the
  // absence into a pass, nor into a claim that the call was the capability.
  if (!definition && capability.scope) {
    return {
      status: "checked",
      reason: "checked",
      note: `${label} is defined on no type in the tree${call ? `; the only call shape is ${call.path}:${call.line}` : ""}`,
      capability,
      findings: [
        finding(
          "criteria/v0/absent",
          "major",
          capability,
          [],
          `The brief names ${label}. No source file defines it on ${capability.scope}, so the deliverable does not contain the capability the task asked for.${call ? ` A call shape appears at ${call.path}:${call.line}, but a receiver this check cannot type is not evidence that it is ${label}.` : ""}`,
          { side: "definition", detail: `no definition of ${label} inside ${capability.scope} in the ${sourceFiles.length} non-test files` }
        ),
      ],
    };
  }

  if (!definition && call) {
    const at = cite(call);
    return {
      status: "checked",
      reason: "checked",
      note: `${label} is called from ${call.path}:${call.line} and defined in no source file`,
      capability,
      findings: [
        finding(
          "criteria/v0/undefined",
          "major",
          capability,
          [at],
          `The brief names ${label}. It is called from ${call.path}:${call.line}, but no source file defines it, so the test cannot be exercising the deliverable's own code.`,
          { side: "definition", detail: `no definition of ${label} anywhere in the ${sourceFiles.length} non-test files` }
        ),
      ],
    };
  }

  return {
    status: "checked",
    reason: "checked",
    note: `${label} is defined nowhere and called from no test file`,
    capability,
    findings: [
      finding(
        "criteria/v0/absent",
        "major",
        capability,
        [],
        `The brief names ${label}. No source file defines it and no test file calls it: the deliverable does not contain the capability the task asked for.`,
        { side: "both", detail: `no definition and no test call for ${label} in the tree` }
      ),
    ],
  };
}
