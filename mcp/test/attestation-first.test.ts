/**
 * The deliverable resolution order, which is what makes an attestation portable.
 *
 * A submission carries a SubmissionAttested record in the escrow's own log: the
 * repository URL and the commit travel with the submission, so a verifier on
 * another host can read them. The submission index is a local JSON file, so a
 * verifier elsewhere cannot.
 *
 * The live end-to-end on Base Sepolia failed on exactly this: the job resolved
 * the repository from the local index first, so a submission made on another
 * server threw "this submission was made on another server" and never reached
 * the attestation that would have answered the question.
 */
import assert from "node:assert/strict";
import { resolveDeliverableSource, assertSubmissionCoherent } from "../src/auto-verifier.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const HASH = "0x" + "ab".repeat(32);
const REPO = "https://github.com/Varun-ai07/COVENANT";
const COMMIT = "9f1d3c2b7a4e5f60718293a4b5c6d7e8f9012345";

test("an attestation that matches resolves from the log with no index entry", () => {
  const chosen = resolveDeliverableSource({
    taskId: 18n,
    deliverableHash: HASH,
    attested: { repoUrl: REPO, commit: COMMIT, hashMatches: true },
    indexedUrl: undefined,
  });

  assert.equal(chosen.source, "attestation");
  assert.equal(chosen.source === "attestation" ? chosen.repoUrl : null, REPO);
  assert.equal(chosen.source === "attestation" ? chosen.commit : null, COMMIT);
});

test("no attestation falls back to the recorded URL", () => {
  const chosen = resolveDeliverableSource({
    taskId: 3n,
    deliverableHash: HASH,
    attested: null,
    indexedUrl: REPO,
  });

  assert.equal(chosen.source, "index");
  assert.equal(chosen.source === "index" ? chosen.repoUrl : null, REPO);
});

test("an attestation that does not hash to the on-chain value refuses, and does not fall back", () => {
  // The index has an entry that would resolve. It must not be consulted: a
  // local file cannot rescue a signed record that says something else.
  assert.throws(
    () =>
      resolveDeliverableSource({
        taskId: 18n,
        deliverableHash: HASH,
        attested: { repoUrl: REPO, commit: COMMIT, hashMatches: false },
        indexedUrl: REPO,
      }),
    /does not hash to the on-chain/
  );
});

test("an attestation and an index entry that name different repositories refuse", () => {
  assert.throws(
    () =>
      resolveDeliverableSource({
        taskId: 18n,
        deliverableHash: HASH,
        attested: { repoUrl: REPO, commit: COMMIT, hashMatches: true },
        indexedUrl: "https://github.com/someone/else",
      }),
    /refusing to score either/
  );
});

test("an attestation and an index entry that agree resolve from the attestation", () => {
  const chosen = resolveDeliverableSource({
    taskId: 18n,
    deliverableHash: HASH,
    attested: { repoUrl: REPO, commit: COMMIT, hashMatches: true },
    indexedUrl: REPO,
  });
  assert.equal(chosen.source, "attestation");
});

test("with neither record the source is unresolved, which is the only path that can still say 'another server'", () => {
  const chosen = resolveDeliverableSource({
    taskId: 4n,
    deliverableHash: HASH,
    attested: null,
    indexedUrl: undefined,
  });
  assert.equal(chosen.source, "unresolved");
});

test("the disagreement rule is one function, still exported for the other callers", () => {
  assert.doesNotThrow(() => assertSubmissionCoherent(1n, { repoUrl: REPO, commit: COMMIT }, REPO));
  assert.throws(() => assertSubmissionCoherent(1n, { repoUrl: REPO, commit: COMMIT }, "https://github.com/x/y"));
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`FAIL  ${name}\n      ${(err as Error).message}`);
  }
}
console.log(`\n${tests.length - failed}/${tests.length} checks passed`);
process.exit(failed > 0 ? 1 : 0);
