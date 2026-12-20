/**
 * The order the deliverable is resolved in, and the one case that must refuse.
 *
 * A submission carries a SubmissionAttested record in the escrow's own log: the
 * repository URL and the commit travel with it, so a verifier on another host
 * can read them. The submission index is a local JSON file, so a verifier
 * elsewhere cannot.
 *
 * The live end-to-end on Base Sepolia failed on this: the escrow held a real
 * attestation, and the job still stopped because the non-portable lookup ran
 * first. These tests pin the order and the refusal, not an implementation.
 */
import assert from "node:assert/strict";
import { chooseRepoUrl, assertAttestationMatches } from "../src/auto-verifier.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const HASH = "0x" + "ab".repeat(32);
const OTHER = "0x" + "cd".repeat(32);
const REPO = "https://github.com/Varun-ai07/COVENANT";

test("an attested repository is used even when the index has an entry too", () => {
  const chosen = chooseRepoUrl({ repoUrl: REPO }, "https://github.com/someone/else");
  assert.equal(chosen.source, "attestation");
  assert.equal(chosen.repoUrl, REPO);
});

test("an attested repository is used with no index entry at all, which is the other-host case", () => {
  const chosen = chooseRepoUrl({ repoUrl: REPO }, undefined);
  assert.equal(chosen.source, "attestation");
  assert.equal(chosen.repoUrl, REPO);
});

test("no attestation falls back to the recorded URL", () => {
  const chosen = chooseRepoUrl(null, REPO);
  assert.equal(chosen.source, "index");
  assert.equal(chosen.repoUrl, REPO);
});

test("no attestation and no index entry is unresolved, the only path that can say 'another server'", () => {
  const chosen = chooseRepoUrl(null, undefined);
  assert.equal(chosen.source, "unresolved");
});

test("an attestation with an empty repository URL falls back rather than scoring nothing", () => {
  const chosen = chooseRepoUrl({ repoUrl: "" }, REPO);
  assert.equal(chosen.source, "index");
});

test("an attestation that hashes to the on-chain value passes", () => {
  assert.doesNotThrow(() => assertAttestationMatches(18n, HASH, HASH.toUpperCase().replace("0X", "0x")));
});

test("an attestation that does not hash to the on-chain value refuses", () => {
  assert.throws(() => assertAttestationMatches(18n, HASH, OTHER), /refusing rather than falling back/);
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
