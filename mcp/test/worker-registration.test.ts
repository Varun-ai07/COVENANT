/**
 * The worker-registration rule, and the proof that both signing paths use it.
 *
 * The escrow will pay any address named as a worker. The stake is what makes a
 * worker accountable, so both the auto-verifier and the bot refuse to sign for a
 * worker that CovenantIdentity does not know. They used to disagree — the loop
 * refused and the bot signed — so this test pins the shared implementation and
 * asserts that neither path carries its own copy of the check.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { assertWorkerRegistered } from "../src/lib/worker-registration.js";

const here = dirname(fileURLToPath(import.meta.url));
const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const IDENTITY = "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf" as const;
const WORKER = "0x5260956747Aff01B7f487057a3AB562E9Aff4873" as const;

const reader = (answer: boolean | Error) => ({
  calls: [] as unknown[],
  async readContract(args: unknown) {
    this.calls.push(args);
    if (answer instanceof Error) throw answer;
    return answer;
  },
});

test("a registered worker passes and the check reads isRegistered for that worker", async () => {
  const client = reader(true);
  await assertWorkerRegistered(client as never, IDENTITY, WORKER);
  const call = client.calls[0] as { address: string; functionName: string; args: string[] };
  assert.equal(call.functionName, "isRegistered");
  assert.equal(call.address.toLowerCase(), IDENTITY.toLowerCase());
  assert.equal(call.args[0].toLowerCase(), WORKER.toLowerCase());
});

test("an unregistered worker is refused with a reason naming the worker and the stake", async () => {
  await assert.rejects(
    () => assertWorkerRegistered(reader(false) as never, IDENTITY, WORKER),
    (err: Error) => {
      assert.match(err.message, /not a registered agent/);
      assert.match(err.message, new RegExp(WORKER, "i"));
      assert.match(err.message, /stake/);
      return true;
    }
  );
});

test("an RPC failure is not read as registration", async () => {
  await assert.rejects(() =>
    assertWorkerRegistered(reader(new Error("connect ECONNREFUSED")) as never, IDENTITY, WORKER)
  );
});

// ── Both paths share the one implementation ─────────────────────

test("the auto-verifier calls the shared check and keeps no private copy", () => {
  // From the package, not from a path that assumes the directory is named mcp.
  const src = readFileSync(join(here, "../src/auto-verifier.ts"), "utf-8");
  assert.match(src, /import \{ assertWorkerRegistered \} from "\.\/lib\/worker-registration\.js"/);
  assert.match(src, /await assertWorkerRegistered\(/);
  assert.doesNotMatch(src, /functionName: "isRegistered"/);
});

const BOT = join(here, "..", "..", "agents", "scripts", "verifier-bot.ts");
const hasBot = existsSync(BOT);
const skipped: string[] = [];
const skip = (name: string, why: string) => {
  skipped.push(`${name} (${why})`);
  console.log(`SKIP  ${name} — ${why}`);
};
if (!hasBot) {
  skip("the bot calls the shared check and keeps no private copy", "agents/ is not beside this package");
  skip("the bot refuses before it signs: the check precedes the wallet path", "agents/ is not beside this package");
}

if (hasBot) test("the bot calls the shared check and keeps no private copy", () => {
  const src = readFileSync(BOT, "utf-8");
  assert.match(src, /import \{ assertWorkerRegistered \} from "\.\.\/\.\.\/mcp\/src\/lib\/worker-registration\.js"/);
  assert.match(src, /await assertWorkerRegistered\(/);
  assert.doesNotMatch(src, /functionName: "isRegistered"/);
});

if (hasBot) test("the bot refuses before it signs: the check precedes the wallet path", () => {
  const src = readFileSync(BOT, "utf-8");
  const check = src.indexOf("await assertWorkerRegistered(");
  const sign = src.indexOf("walletClient.writeContract", check);
  assert.ok(check > 0, "check present");
  assert.ok(sign > check, "the registration check sits before any write");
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
console.log(`\nworker-registration: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
