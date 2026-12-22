/**
 * Event polling tests — the one path an integrating agent has to receive events.
 *
 * COVENANT has no push delivery, so the poll call has to be right on its own:
 * the range it reads, the cursor it hands back, and the refusal on the webhook
 * actions that used to accept a URL and post nothing.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { planPollRange, chunkRanges, POLLED_EVENT_NAMES } from "../src/lib/event-poll.js";
import { registerEventsTools } from "../src/tools/corven-events.js";
import { registerStatsTools } from "../src/tools/corven-stats.js";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

type Registered = {
  name: string;
  config: { description: string; inputSchema: Record<string, { options?: string[] }> };
  handler?: (args: Record<string, unknown>) => Promise<{ content: { text: string }[]; isError?: boolean }>;
};

function capture(register: (server: never) => void): Registered[] {
  const registered: Registered[] = [];
  const server = {
    registerTool(name: string, config: Registered["config"], handler: Registered["handler"]) {
      registered.push({ name, config, handler });
    },
  };
  register(server as never);
  return registered;
}

// ── the range a poll reads ─────────────────────────────────────

test("a range inside the span is read exactly as asked", () => {
  const range = planPollRange(1_000n, 2_000n);
  assert.equal(range.fromBlock, 1_000n);
  assert.equal(range.toBlock, 2_000n);
  assert.equal(range.truncated, false);
});

test("a range longer than the span keeps the most recent blocks and says so", () => {
  const range = planPollRange(0n, 100_000n, undefined, 50_000n);
  assert.equal(range.toBlock, 100_000n);
  assert.equal(range.fromBlock, 50_001n);
  assert.equal(range.truncated, true);
});

test("an explicit toBlock wins over the chain head", () => {
  const range = planPollRange(1_000n, 9_000n, 5_000n);
  assert.equal(range.toBlock, 5_000n);
  assert.equal(range.fromBlock, 1_000n);
});

test("a fromBlock past the head reads nothing and is not called truncated", () => {
  const range = planPollRange(2_000n, 1_000n);
  assert.equal(range.fromBlock, 2_000n);
  assert.equal(range.toBlock, 1_000n);
  assert.equal(range.truncated, false);
});

test("ranges are split into chunks that cover every block once", () => {
  const chunks = chunkRanges(100n, 15_099n, 5_000n);
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks[0], { fromBlock: 100n, toBlock: 5_099n });
  assert.deepEqual(chunks[1], { fromBlock: 5_100n, toBlock: 10_099n });
  assert.deepEqual(chunks[2], { fromBlock: 10_100n, toBlock: 15_099n });
});

// ── the events it covers ──────────────────────────────────────

test("every dispute transition an integrator needs is polled", () => {
  for (const name of [
    "TaskDisputed",
    "DisputeCreated",
    "DisputeRuled",
    "RulingChallenged",
    "AppealResolved",
    "DisputeVoided",
    "DisputeSettled",
  ]) {
    assert.ok(POLLED_EVENT_NAMES.includes(name), `${name} is not polled`);
  }
});

// ── the tool surface ──────────────────────────────────────────

test("corven_events registers one tool whose only action is poll", () => {
  const [tool] = capture(registerEventsTools);
  assert.equal(tool?.name, "corven_events");
  assert.deepEqual(tool?.config.inputSchema.action.options, ["poll"]);
});

test("the events description says plainly that there is no push delivery", () => {
  const [tool] = capture(registerEventsTools);
  assert.match(tool!.config.description, /no push delivery/i);
  assert.match(tool!.config.description, /nextFromBlock/);
  assert.match(tool!.config.description, /corven_arbitration/);
});

// ── the webhook actions that used to lie ──────────────────────

test("subscribe refuses and sends the caller to the poll call", async () => {
  const tools = capture(registerStatsTools);
  const stats = tools.find((t) => t.name === "corven_stats")!;
  const result = await stats.handler!({ action: "subscribe", url: "https://example.com/hook", events: ["DisputeCreated"] });
  assert.equal(result.isError, true);
  const text = result.content[0].text;
  assert.match(text, /Push delivery is not implemented/);
  assert.match(text, /corven_events/);
  assert.match(text, /poll/);
});

test("list_hooks does not pretend a subscription exists", async () => {
  const tools = capture(registerStatsTools);
  const stats = tools.find((t) => t.name === "corven_stats")!;
  const result = await stats.handler!({ action: "list_hooks" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /does not post events to a URL/);
});
