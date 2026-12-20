/**
 * Failover, and saying which endpoint answered.
 *
 * While sepolia.base.org was failing, the loop saw no events and there was no
 * way to tell a dead endpoint from a broken lookback. The transport tries the
 * endpoints in order and names the one that served.
 */
import assert from "node:assert/strict";
import { failoverTransport, rpcUrls, describeRpcServing } from "../src/lib/rpc-failover.js";

const tests: Array<[string, () => Promise<void> | void]> = [];
const test = (name: string, fn: () => Promise<void> | void) => tests.push([name, fn]);

const client = (behaviour: () => Promise<unknown>, calls: string[], tag: string) => ({
  async request() {
    calls.push(tag);
    return behaviour();
  },
});

test("the second endpoint serves when the first is down, and the log says so", async () => {
  const calls: string[] = [];
  const transport = failoverTransport(
    [client(async () => { throw new Error("RPC Request failed"); }, calls, "primary"), client(async () => "0x10", calls, "secondary")],
    ["https://primary.example", "https://secondary.example"]
  );
  const result = await transport.request({ method: "eth_blockNumber" });
  assert.equal(result, "0x10");
  assert.deepEqual(calls, ["primary", "secondary"]);
  assert.equal(describeRpcServing(), "https://secondary.example");
});

test("every endpoint failing is one error, not a hang", async () => {
  const calls: string[] = [];
  const transport = failoverTransport(
    [client(async () => { throw new Error("down"); }, calls, "a"), client(async () => { throw new Error("also down"); }, calls, "b")],
    ["https://a.example", "https://b.example"]
  );
  await assert.rejects(() => transport.request({ method: "eth_blockNumber" }));
  assert.deepEqual(calls, ["a", "b"]);
});

test("the primary is preferred and used alone when it works", async () => {
  const calls: string[] = [];
  const transport = failoverTransport(
    [client(async () => "0x1", calls, "primary"), client(async () => "0x2", calls, "secondary")],
    ["https://primary.example", "https://secondary.example"]
  );
  assert.equal(await transport.request({ method: "eth_blockNumber" }), "0x1");
  assert.deepEqual(calls, ["primary"]);
});

test("more than one endpoint is always configured", () => {
  const urls = rpcUrls();
  assert.ok(urls.length >= 2, `only ${urls.length} endpoint(s)`);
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
console.log(`\nrpc-failover: ${tests.length - failed}/${tests.length} passed`);
if (failed) process.exit(1);
