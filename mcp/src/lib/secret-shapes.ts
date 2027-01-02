/**
 * The credential shapes, read from the one table both engines use.
 *
 * verifier/shared/secret-shapes.json is the specification: nine prefix rules, two structural
 * rules and the assignment rule, each carrying its own boundary, body charset, minimum and
 * allowlist, and a lengthSource that says where the minimum came from. The TypeScript engine
 * reads it at runtime and the Rust engine embeds it with include_str!, exactly as both already
 * read verifier/shared/published-dev-keys.json - so a moved path breaks the build instead of
 * letting two hand-written copies drift apart again.
 *
 * Nothing here decides severity or wording: a hit names the rule and the value it matched, and
 * the caller turns that into a finding. That split is deliberate - the allowlists live in the
 * table and the reporting lives in the scanner.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PrefixRule {
  id: string;
  kind: "prefix";
  prefix: string | string[];
  boundary?: string;
  bodyCharset: string;
  minimum: number;
  exact?: boolean;
  allowlist?: unknown[];
  requireBodyCharacter?: string[];
  prefixPattern?: string;
  note?: string;
}

export interface StructuralRule {
  id: string;
  kind: "structured-prefix" | "pem-block";
  prefix?: string | string[];
  boundary?: string;
  bodyCharset?: string;
  minimum?: number;
  allowlist?: unknown[];
  beginLabels?: string[];
  beginTemplate?: string;
  endTemplate?: string;
  requires?: {
    body?: { withinNonEmptyLinesAfterBegin?: number; minLineLength?: number; charset?: string };
    end?: { labelMustEqualBeginLabel?: boolean; searchAheadLines?: number };
  };
  shape?: { description?: string; regex?: string; appliesTo?: string };
  note?: string;
}

export interface SecretShapes {
  version: number;
  boundaryDefault: { before: "not-in" | string; charset: string };
  commentPolicy: { prefixRules?: string; structuralRules?: string; assignmentRule?: string };
  skip: {
    segments?: string[];
    extensions?: string[];
    filenames?: string[];
    maxFileBytes?: number;
    maxLineChars?: number;
  };
  prefixRules: PrefixRule[];
  structuralRules: StructuralRule[];
  assignmentRule: {
    id: string;
    keys: string[];
    separator: string;
    quotes: string[];
    minValueLength: number;
    valueCharset: string;
    minEntropyBitsPerChar: number;
    skipCommentedLines: boolean;
    placeholderPrefixes: string[];
    placeholderInterpolation: string;
    placeholderAllSame: string[];
  };
  allowlists: Record<string, { kind?: string; suffix?: string; values?: unknown[] }>;
}

export interface ShapeHit {
  rule: string;
  value: string;
  start: number;
}

/**
 * Where the table is, found the way the published-development-key list is found: by walking up
 * from the working directory, because the compiled engine is loaded from dist/ and a path
 * derived from this module's own location resolves against the build output.
 */
export function secretShapesPath(): string {
  let here = process.cwd();
  for (let up = 0; up < 6; up += 1) {
    const candidate = join(here, "verifier", "shared", "secret-shapes.json");
    if (existsSync(candidate)) return candidate;
    here = dirname(here);
  }
  return "";
}

let cached: SecretShapes | null = null;

/**
 * The table, or null when it cannot be read.
 *
 * Null is not "no rules": a scanner that cannot read its table must not report a clean tree, so
 * the caller decides what to do with the failure and the engine treats it as a refusal rather
 * than as zero findings.
 */
export function loadSecretShapes(): SecretShapes | null {
  if (cached) return cached;
  const path = secretShapesPath();
  if (!path) return null;
  try {
    cached = JSON.parse(readFileSync(path, "utf-8")) as SecretShapes;
    return cached;
  } catch {
    return null;
  }
}

const classOf = (charset: string) => new RegExp(`[${charset}]`);

/** How many characters at `from` are drawn from `charset`, consecutively. */
function bodyRun(line: string, from: number, charset: string): string {
  const re = new RegExp(`^[${charset}]*`);
  const m = re.exec(line.slice(from));
  return m ? m[0] : "";
}

/**
 * A boundary is the character before the prefix: absent, or outside the default charset.
 *
 * This is the TypeScript engine's word boundary applied consistently, and it is what keeps a
 * prefix inside a longer identifier (`xsk_live_...`) from reading as a credential.
 */
function boundaryOk(line: string, at: number, shapes: SecretShapes): boolean {
  if (at === 0) return true;
  return !classOf(shapes.boundaryDefault.charset).test(line[at - 1]);
}

/** The prefixes a rule names, in the order it names them. */
const prefixesOf = (rule: { prefix?: string | string[] }): string[] =>
  Array.isArray(rule.prefix) ? rule.prefix : rule.prefix ? [rule.prefix] : [];

/** Rules whose prefix would otherwise be swallowed by a looser rule's prefix. */
const SHADOWED_BY: Record<string, string[]> = {
  "openai-key": ["sk_live_", "sk_test_", "sk-ant-", "sk-proj-"],
};

/**
 * Every prefix hit on one line.
 *
 * The body test is the whole point: a prefix alone is a pattern, and a detector's own source is
 * full of them. A credential needs the prefix, a boundary before it, and a body of at least the
 * rule's minimum drawn from the rule's own charset.
 */
export function matchPrefixRules(shapes: SecretShapes, line: string): ShapeHit[] {
  const hits: ShapeHit[] = [];
  for (const rule of shapes.prefixRules) {
    // A rule may carry a pattern instead of a literal prefix - a scoped GitLab token is an
    // optional scope, a hyphen and glpat-. The boundary is evaluated at the START OF THE WHOLE
    // PATTERN, never at the bare prefix: a scoped token legitimately carries a hyphen before
    // glpat-, so a test there could only ever reject every scoped token that exists. And there is
    // no fallback to the bare prefix when the scoped form fails: the character before glpat- in
    // an over-long identifier is the hyphen that ended it, which is in the boundary charset, so
    // the rejection at that position is what keeps the fallback from firing.
    if (rule.prefixPattern) {
      const re = new RegExp(rule.prefixPattern, "g");
      for (let m = re.exec(line); m !== null; m = re.exec(line)) {
        const at = m.index;
        if (!boundaryOk(line, at, shapes)) continue;
        const body = bodyRun(line, at + m[0].length, rule.bodyCharset);
        if (body.length < rule.minimum) continue;
        if (rule.requireBodyCharacter?.length && !rule.requireBodyCharacter.some((c) => body.includes(c))) continue;
        hits.push({ rule: rule.id, value: `${m[0]}${body}`, start: at });
        break;
      }
      continue;
    }
    for (const prefix of prefixesOf(rule)) {
      let from = 0;
      for (;;) {
        const at = line.indexOf(prefix, from);
        if (at === -1) break;
        from = at + 1;
        if (!boundaryOk(line, at, shapes)) continue;
        const shadow = SHADOWED_BY[rule.id];
        if (shadow && shadow.some((s) => line.startsWith(s, at))) continue;
        const body = bodyRun(line, at + prefix.length, rule.bodyCharset);
        if (body.length < rule.minimum) continue;
        if (rule.requireBodyCharacter?.length && !rule.requireBodyCharacter.some((c) => body.includes(c))) continue;
        hits.push({ rule: rule.id, value: `${prefix}${body}`, start: at });
        break;
      }
    }
  }
  return hits;
}

/** The token around a hit: the run of non-space characters that contains it. */
function tokenAt(line: string, at: number): string {
  let start = at;
  let end = at;
  while (start > 0 && !/\s/.test(line[start - 1])) start -= 1;
  while (end < line.length && !/\s/.test(line[end])) end += 1;
  return line.slice(start, end).replace(/^[("'`\[]+|[)"'`,;.\]]+$/g, "");
}

/**
 * The structural rules: a Slack token's shape, and a PEM block's three-part conjunction.
 *
 * The PEM rule needs the lines after the header, so it takes the file's lines and the index.
 * The END is built from the same label as the BEGIN, which is what makes label equality
 * structural rather than a second check that can drift.
 */
export function matchStructuralRules(shapes: SecretShapes, lines: string[], index: number): ShapeHit[] {
  const line = lines[index];
  const hits: ShapeHit[] = [];
  for (const rule of shapes.structuralRules) {
    if (rule.kind === "structured-prefix" && rule.shape?.regex) {
      const re = new RegExp(rule.shape.regex);
      for (const prefix of prefixesOf(rule)) {
        const at = line.indexOf(prefix);
        if (at === -1) continue;
        if (!boundaryOk(line, at, shapes)) continue;
        const token = tokenAt(line, at);
        if (!re.test(token)) continue;
        hits.push({ rule: rule.id, value: token, start: at });
        break;
      }
      continue;
    }
    if (rule.kind === "pem-block" && rule.beginTemplate && rule.endTemplate && rule.beginLabels?.length) {
      for (const label of rule.beginLabels) {
        const begin = rule.beginTemplate.replace("{label}", label);
        const at = line.indexOf(begin);
        if (at === -1) continue;
        const bodySpec = rule.requires?.body ?? {};
        const charset = bodySpec.charset ?? "A-Za-z0-9+/=";
        const minLength = bodySpec.minLineLength ?? 40;
        const within = bodySpec.withinNonEmptyLinesAfterBegin ?? 5;
        const bodyRe = new RegExp(`^[${charset}]{${minLength},}$`);
        let seen = 0;
        let hasBody = false;
        for (let j = index + 1; j < lines.length && seen < within; j += 1) {
          if (lines[j].trim() === "") continue;
          seen += 1;
          if (bodyRe.test(lines[j].trim())) {
            hasBody = true;
            break;
          }
        }
        if (!hasBody) continue;
        const end = rule.endTemplate.replace("{label}", label);
        const ahead = rule.requires?.end?.searchAheadLines ?? 400;
        let hasEnd = false;
        for (let j = index + 1; j < lines.length && j <= index + ahead; j += 1) {
          if (lines[j].includes(end)) {
            hasEnd = true;
            break;
          }
        }
        if (!hasEnd) continue;
        hits.push({ rule: rule.id, value: begin, start: at });
        break;
      }
    }
  }
  return hits;
}

/** Whether a path is one this scan does not read, by the table's own skip rules. */
export function skippedPath(shapes: SecretShapes, file: string): boolean {
  const segments = shapes.skip.segments ?? [];
  if (file.split("/").some((segment) => segments.includes(segment))) return true;
  const filenames = shapes.skip.filenames ?? [];
  const name = file.split("/").pop() ?? file;
  if (filenames.includes(name)) return true;
  // The table's extension list is empty on purpose - no file class is skipped - and this reads
  // it rather than hard-coding that, so the day a measured case earns an entry it takes effect
  // here without a second edit.
  const extensions = shapes.skip.extensions ?? [];
  return extensions.some((ext) => file.toLowerCase().endsWith(ext.toLowerCase()));
}

/** Whether a line is a comment, for the rules whose comment policy skips them. */
export const isCommentLine = (line: string): boolean => /^\s*(?:\/\/|#|\*)/.test(line);


/** Shannon entropy per character, the measure the assignment rule's floor is stated in. */
export function entropyPerChar(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / value.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * The placeholder shapes the table names: a known prefix, an interpolation, or a value made of
 * one repeated character. These are how a documented example is told from a live value without
 * an allowlist entry per example.
 */
function isPlaceholderValue(value: string, rule: SecretShapes["assignmentRule"]): boolean {
  if (value.includes(rule.placeholderInterpolation)) return true;
  const lower = value.toLowerCase();
  if (rule.placeholderPrefixes.some((p) => lower.startsWith(p.toLowerCase()))) return true;
  return rule.placeholderAllSame.some((c) => new RegExp(`^${c.replace(/[*]/g, "\\*")}+$`).test(value));
}

/**
 * The assignment rule: a key name, a separator, a quoted value, and a value that is neither a
 * placeholder nor low-entropy.
 *
 * Every number and every word here comes from the table - the names, the separator, the quote
 * characters, the length floor, the entropy floor, the placeholder shapes and whether a
 * commented line is skipped. The value's own charset is the one thing the table does not name,
 * so it stays the engine's: [A-Za-z0-9_-].
 */
export function matchAssignmentRule(shapes: SecretShapes, line: string): ShapeHit | null {
  const rule = shapes.assignmentRule;
  if (!rule || !rule.keys?.length) return null;
  if (rule.skipCommentedLines && isCommentLine(line)) return null;
  // The value is what sits between the quotes: captured whole and then validated, not a run
  // scanned from the name to its end. The difference shows on a value whose last character is
  // outside the charset - a scan stops early and calls the shorter run the value, which is how
  // two engines end up disagreeing about the same line.
  const re = new RegExp(`\\b(?:${rule.keys.join("|")})\\s*${rule.separator}\\s*(["'])([^"']*)\\1`);
  const match = re.exec(line);
  if (!match) return null;
  const value = match[2];
  if (value.length < rule.minValueLength) return null;
  // The charset is a validation on the captured value: every character must be one the table
  // allows, so a dotted value (usually a hostname) is not a key and a base64 value with +, / or
  // = padding is.
  if (!new RegExp(`^[${rule.valueCharset}]+$`).test(value)) return null;
  if (isPlaceholderValue(value, rule)) return null;
  if (entropyPerChar(value) < rule.minEntropyBitsPerChar) return null;
  return { rule: rule.id, value, start: match.index };
}
