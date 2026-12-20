/**
 * Two places define the signature schemes, and they have to mean the same thing.
 *
 * The verifier's own numbers live in `src/lib/commit-signature.ts`. The contracts
 * suite cannot import them: the Solidity job has no build of this package, so its
 * helper declares the same constants by hand. That is a duplicate, and a
 * duplicate that drifts is silent: an attestation naming scheme 2 for a scheme 1
 * commit is refused by the verifier, which is exactly how a live run was lost.
 *
 * This test is the other side of that bargain. The mcp job has the whole repo
 * checked out, so it reads the contracts helper as text and asserts the two
 * definitions are equal - every scheme, the same number, no extras on either
 * side. Adding a scheme means changing both files, and this is what says so.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { SIGNATURE_SCHEMES } from "../src/lib/commit-signature.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const HERE = dirname(fileURLToPath(import.meta.url));
const HELPER = join(HERE, "..", "..", "contracts", "test", "helpers", "attestation.cjs");

/** The object literal a CommonJS helper declares as `const KEY_SCHEME = {...}`. */
function readContractHelperSchemes(): Record<string, number> {
  const source = readFileSync(HELPER, "utf8");
  const match = source.match(/const KEY_SCHEME = \{([^}]*)\}/);
  assert.ok(match, `${HELPER} no longer declares KEY_SCHEME, so this check cannot see it`);
  const found: Record<string, number> = {};
  for (const entry of match![1].split(",")) {
    const pair = entry.match(/(\w+)\s*:\s*(\d+)/);
    if (pair) found[pair[1]] = Number(pair[2]);
  }
  return found;
}

test("the contracts test helper uses the same scheme numbers as the verifier", () => {
  const helper = readContractHelperSchemes();
  assert.deepEqual(
    helper,
    { ...SIGNATURE_SCHEMES },
    `contracts/test/helpers/attestation.cjs says ${JSON.stringify(helper)} but src/lib/commit-signature.ts says ` +
      `${JSON.stringify(SIGNATURE_SCHEMES)}. An attestation naming the wrong number is refused by the verifier.`
  );
});

test("every scheme the verifier knows is in the helper, by name", () => {
  const helper = readContractHelperSchemes();
  for (const name of Object.keys(SIGNATURE_SCHEMES)) {
    assert.ok(name in helper, `scheme "${name}" exists in the verifier but not in the contracts helper`);
  }
});

test("the contracts helper's commit detector returns the numbers it declares", async () => {
  // The detector maps an armor header to a scheme; if it returned a literal the
  // constants test above would not catch it. Read the function and assert it uses
  // KEY_SCHEME rather than numbers of its own.
  const source = readFileSync(HELPER, "utf8");
  const body = source.slice(source.indexOf("function schemeOfCommit"), source.indexOf("function sha256Hex"));
  assert.ok(body.length > 0, "schemeOfCommit is gone from the contracts helper");
  assert.ok(
    /return KEY_SCHEME\.(ssh|openpgp)/.test(body),
    "schemeOfCommit no longer returns KEY_SCHEME.<name>, so its numbers can drift from the constants"
  );
  assert.ok(
    !/return\s+[12]\b/.test(body),
    "schemeOfCommit returns a bare number; it must return the named constant so this check keeps meaning something"
  );
});

let failed = 0;
for (const [name, fn] of tests) {
  try {
    await fn();
    console.log(`  ok   ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL ${name}\n       ${(err as Error).message}`);
  }
}
console.log(`\nscheme-constants: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
