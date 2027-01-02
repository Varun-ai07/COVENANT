// Secret-shape fixtures: one pair per provider, at the table's minimum and one character below it.
//
// Written by the reviewer of the secrets-shape branch, not by the train. Review it like any other
// submitted change; the author is not the reviewer.
//
// What this is for. The two engines disagreed on 13 of 22 fixtures, and the reason nothing caught it
// was that no case sat near a threshold: the one planted key in the calibration corpus is exactly 24
// characters, which is inside both matchers, so 16 against 24 was invisible. A pair - the minimum,
// and the minimum minus one - pins the two thresholds together and fails the build the moment either
// engine moves one.
//
// Every credential below is assembled from parts at runtime. Nothing in this file is a contiguous
// credential, because this file sits inside the tree it scans: a literal key here would be a finding
// against the repository, which is exactly what happened to the table's PEM headers before they were
// stored as labels. The self-scan case at the end is the same rule applied to this file.
//
// Contract assumed: the adversarial runner's own helpers - add(group, id, expected, build, check),
// goodBase(dir), tree(dir, files), caught, notCaught - as they exist in
// verifier/calibration/adversarial/run.mjs. If the both-engines harness on the branch has a different
// shape, adapt the register function and keep the case ids: guards.json keys on the ids.

// Assembled so that no prefix and body are ever adjacent in this file's text.
const S = (...parts) => parts.join("");
const rep = (c, n) => c.repeat(n);

const PREFIX = {
  stripe: S("sk_", "live_"),
  github: S("gh", "p_"),
  githubOauth: S("gh", "o_"),
  gitlab: S("gl", "pat-"),
  google: S("AI", "za"),
  aws: S("AK", "IA"),
  openai: S("s", "k-"),
  openaiProject: S("s", "k-", "proj-"),
  anthropic: S("s", "k-", "ant-"),
  slack: S("xo", "xb-"),
};

const PEM_LABEL = S("RSA ", "PRIVATE KEY");
const PEM_OPEN = S("-----BEGIN ", PEM_LABEL, "-----");
const PEM_CLOSE = S("-----END ", PEM_LABEL, "-----");
const PEM_BODY_LINE = rep("MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo4lgOEePzNm0tRgeLezV6ffAt0gun", 1);

const AWS_BODY = "Q3EGRH7Y2K4MNPZX";
// Exactly 32 characters, so the pair below is 32 and 31 and not "long" and "slightly less long".
const OPENAI_BODY = "aB3xY9zQ7wE1rT5uI0oP2sD4fG6hJ8kL";

// The assignment rule's value: varied, long enough, and drawn from the table's valueCharset.
const ASSIGNED_VALUE = "Zx9Qw8Er7Ty6+/Ui5Op4As3Df2Gh1Jk0Lm==";
// A dotted value: long and varied, but a hostname rather than a credential.
const DOTTED_VALUE = "api.example.com/v1/abcdefghijklmnop";

/**
 * Register every case. Called once from the matrix, next to the existing secretCase block.
 *
 * The pair is the point: `at-minimum` must be caught and `one-below` must not, in BOTH engines.
 * A one-sided failure means the two thresholds have drifted apart again.
 */
export function registerSecretShapeCases({ add, goodBase, tree, caught, notCaught }) {
  const secretCase = (id, expected, file, content, check) =>
    add("secrets", id, expected, (dir) => {
      goodBase(dir);
      tree(dir, { [file]: content });
    }, check);

  // Stripe: 24 is the table's floor; the TypeScript engine's 16 is what the pair replaces.
  secretCase("stripe-at-minimum", "caught: sk_live_ with 24 characters is the floor",
    "src/creds.js", `export const K = "${PREFIX.stripe}${rep("a", 24)}";\n`, caught);
  secretCase("stripe-one-below", "not caught: 23 characters is below the floor",
    "src/creds.js", `export const K = "${PREFIX.stripe}${rep("a", 23)}";\n`, notCaught);

  // GitHub: 36 after the prefix, which both engines currently undercut at 30.
  secretCase("github-at-minimum", "caught: ghp_ with 36 characters",
    "src/creds.js", `export const K = "${PREFIX.github}${rep("a", 36)}";\n`, caught);
  secretCase("github-one-below", "not caught: 35 characters is below the floor",
    "src/creds.js", `export const K = "${PREFIX.github}${rep("a", 35)}";\n`, notCaught);
  secretCase("github-oauth-prefix", "caught: gho_ is a live credential the Rust engine does not match today",
    "src/creds.js", `export const K = "${PREFIX.githubOauth}${rep("a", 36)}";\n`, caught);

  // GitLab: exactly 20 after the prefix, and a scoped token carries a segment before it.
  secretCase("gitlab-at-minimum", "caught: glpat- with exactly 20 characters",
    "src/creds.js", `export const K = "${PREFIX.gitlab}${rep("a", 20)}";\n`, caught);
  secretCase("gitlab-one-below", "not caught: 19 characters",
    "src/creds.js", `export const K = "${PREFIX.gitlab}${rep("a", 19)}";\n`, notCaught);
  // The scoped form: the boundary is evaluated at the start of the whole rule pattern
  // (optional scope, hyphen, glpat-, body), not at glpat- itself, because a scoped token
  // legitimately carries a hyphen there. A matcher that tested the boundary at the bare prefix
  // would reject every scoped token that exists; one that fell back to the bare prefix when the
  // scoped form failed would accept an over-long identifier ending in glpat-.
  secretCase("gitlab-scoped", "caught: a scoped token carries a short segment before the prefix",
    "src/creds.js", `export const K = "acme-${PREFIX.gitlab}${rep("a", 20)}";\n`, caught);

  // Google: AIza plus 35, exact.
  secretCase("google-at-minimum", "caught: AIza with 35 characters",
    "src/creds.js", `export const K = "${PREFIX.google}${rep("a", 35)}";\n`, caught);
  secretCase("google-one-below", "not caught: 34 characters",
    "src/creds.js", `export const K = "${PREFIX.google}${rep("a", 34)}";\n`, notCaught);

  // AWS: AKIA plus exactly 16 uppercase or digits.
  secretCase("aws-at-minimum", "caught: AKIA with 16 characters",
    "src/creds.js", `export const K = "${PREFIX.aws}${AWS_BODY}";\n`, caught);
  secretCase("aws-one-below", "not caught: 15 characters",
    "src/creds.js", `export const K = "${PREFIX.aws}${AWS_BODY.slice(0, 15)}";\n`, notCaught);

  // OpenAI classic: 32 is a floor below every observed key, so it excludes nothing real.
  secretCase("openai-at-minimum", "caught: sk- with 32 characters",
    "src/creds.js", `export const K = "${PREFIX.openai}${OPENAI_BODY}";\n`, caught);
  secretCase("openai-one-below", "not caught: 31 characters",
    "src/creds.js", `export const K = "${PREFIX.openai}${OPENAI_BODY.slice(0, 31)}";\n`, notCaught);

  // OpenAI project keys: no published shape, so the rule is the prefix, a floor, and a body character.
  secretCase("openai-project-key", "caught: sk-proj- is invisible to both engines today",
    "src/creds.js", `export const K = "${PREFIX.openaiProject}${rep("a", 10)}-${rep("b", 10)}";\n`, caught);
  secretCase("openai-project-no-separator", "not caught: a project key's body carries a separator",
    "src/creds.js", `export const K = "${PREFIX.openaiProject}${rep("a", 20)}";\n`, notCaught);

  // Anthropic: new coverage, and the reason the classic sk- rule needs a lookahead.
  secretCase("anthropic-key", "caught: sk-ant- must not be read as a classic sk- key",
    "src/creds.js", `export const K = "${PREFIX.anthropic}${rep("a", 10)}-${rep("b", 10)}";\n`, caught);

  // Slack: the structural shape is what stops a pattern literal matching.
  secretCase("slack-structured", "caught: xoxb- followed by digit groups and a secret",
    "src/creds.js", `export const K = "${PREFIX.slack}1234567890-abcdefghij";\n`, caught);
  secretCase("slack-prefix-alone", "not caught: the prefix with no structured body",
    "src/creds.js", `export const K = "${PREFIX.slack}";\n`, notCaught);

  // PEM: the conjunction of header, base64 body line and a matching END label.
  secretCase("pem-complete-block", "caught: header, base64 body and a matching END",
    "src/key.js", `export const K = \`${PEM_OPEN}\n${PEM_BODY_LINE}\n${PEM_CLOSE}\`;\n`, caught);
  secretCase("pem-header-alone", "not caught: a header is a pattern table, not a key",
    "src/pattern.js", `export const H = "${PEM_OPEN}";\n`, notCaught);
  secretCase("pem-body-without-end", "not caught: a body with no matching END is not a block",
    "src/key.js", `export const K = \`${PEM_OPEN}\n${PEM_BODY_LINE}\`;\n`, notCaught);

  // The pattern-text case, which is the one that started the whole item.
  secretCase("pattern-text-not-a-key", "not caught: the matcher's own pattern is not a credential",
    "src/detector.js", "export const RE = /\\bsk_live_[0-9A-Za-z]{16,}/;\n", notCaught);

  // The assignment rule: a base64 value is a credential; a dotted value is a hostname.
  secretCase("assignment-base64-value", "caught: a base64 value with +/= was invisible to both engines",
    "src/config.js", `API_KEY = "${ASSIGNED_VALUE}"\n`, caught);
  secretCase("assignment-dotted-value", "not caught: a dotted value is a hostname, not a credential",
    "src/config.js", `API_KEY = "${DOTTED_VALUE}"\n`, notCaught);
}

/**
 * The ids to add to guards.json, guard G14 (secret_in_tree).
 *
 * G14 currently registers `adv:secrets/aws-access-key` alone, so every other secret case in the
 * matrix - including the six that predate this branch - is invisible to the golden recorder. Adding
 * these makes the set-equality check pass and makes the recorder see a mutation of the secrets gate
 * fail on more than one case.
 */
export const secretShapeGuardCases = [
  "adv:secrets/stripe-at-minimum",
  "adv:secrets/stripe-one-below",
  "adv:secrets/github-at-minimum",
  "adv:secrets/github-one-below",
  "adv:secrets/github-oauth-prefix",
  "adv:secrets/gitlab-at-minimum",
  "adv:secrets/gitlab-one-below",
  "adv:secrets/gitlab-scoped",
  "adv:secrets/google-at-minimum",
  "adv:secrets/google-one-below",
  "adv:secrets/aws-at-minimum",
  "adv:secrets/aws-one-below",
  "adv:secrets/openai-at-minimum",
  "adv:secrets/openai-one-below",
  "adv:secrets/openai-project-key",
  "adv:secrets/openai-project-no-separator",
  "adv:secrets/anthropic-key",
  "adv:secrets/slack-structured",
  "adv:secrets/slack-prefix-alone",
  "adv:secrets/pem-complete-block",
  "adv:secrets/pem-header-alone",
  "adv:secrets/pem-body-without-end",
  "adv:secrets/pattern-text-not-a-key",
  "adv:secrets/assignment-base64-value",
  "adv:secrets/assignment-dotted-value",
];

/**
 * Secret cases that already exist in the matrix and are also unregistered, so the set-equality check
 * will still fail with only the 25 above added. G14 names one case today; these are the rest of the
 * same guard's cases, and registering them is what makes the recorder see the gate's mutation fail
 * on more than a single example.
 */
export const preexistingSecretGuardCases = [
  "adv:secrets/private-key-block",
  "adv:secrets/dotenv-committed",
  "adv:secrets/dist-key-committed",
  "adv:secrets/vendor-key-committed",
  "adv:secrets/jwt-token",
  "adv:secrets/obvious-fake-in-test",
];
