/**
 * The brief, bound to the task, and what happens when it is edited.
 *
 * The property this file exists for is the one COVENANT's claim rests on: the
 * document a deliverable is judged against is the document the client committed
 * to. Everything else here supports it - where the commitment is read from, how
 * the pre-upgrade path differs, and what a run says when it cannot reach a
 * commitment at all.
 *
 * The central case is the last one: a brief that was edited after the task was
 * created must FAIL the comparison. If it passed, the commitment would be
 * decoration and a worker could rewrite the terms of their own work.
 */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { test as nodeTest } from "node:test";
import { keccak256, toBytes } from "viem";
import {
  TASK_BRIEF_BOUND_EVENT,
  TASK_CREATED_EVENT,
  bindBrief,
  hashBrief,
  readBriefCommitment,
  readBriefFromTree,
  type BriefLogClient,
} from "../src/lib/brief-binding.js";
import { scoreRepository } from "../src/lib/verify.js";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

const BRIEF = JSON.stringify({
  v: 1,
  summary: "Fee module with a CLI",
  criteria: [{ id: "AC-1", weight: "required", kind: "symbol", text: "A function computes the fee.", check: { symbol: "compute_fee" } }],
});

const ESCROW = "0xFD081B5cB8bAE37DC878078bE3165932b0bC0BB3" as `0x${string}`;

/**
 * A chain that answers getLogs from a fixed set of logs.
 *
 * It records the ranges it was asked for, so a test can prove the submission
 * block was read directly instead of the whole history being walked.
 */
function fakeChain(logs: Array<{ event: string; args: Record<string, unknown>; blockNumber: bigint }>, tip = 1_000_000n) {
  const ranges: Array<{ event: string; from: bigint; to: bigint }> = [];
  const client: BriefLogClient = {
    getBlockNumber: async () => tip,
    getLogs: async ({ event, fromBlock, toBlock }) => {
      const name = (event as { name?: string }).name ?? "";
      ranges.push({ event: name, from: fromBlock, to: toBlock });
      return logs
        .filter((l) => l.event === name && l.blockNumber >= fromBlock && l.blockNumber <= toBlock)
        .map((l) => ({ args: l.args, blockNumber: l.blockNumber, transactionHash: `0x${"ab".repeat(32)}` }));
    },
  };
  return { client, ranges };
}

async function withTree(files: Record<string, string | Buffer>, fn: (dir: string) => Promise<void> | void) {
  const dir = mkdtempSync(join(tmpdir(), "covenant-brief-binding-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = join(dir, rel);
      mkdirSync(join(full, ".."), { recursive: true });
      writeFileSync(full, content);
    }
    await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("hashBrief is keccak256 of the bytes, not of a pointer", () => {
  assert.equal(hashBrief(BRIEF), keccak256(toBytes(BRIEF)));
  // The old value the tool wrote: keccak of the CID string. It is a different
  // value, which is the whole reason nothing downstream could be compared.
  const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
  assert.notEqual(hashBrief(BRIEF), hashBrief(cid));
});

test("a brief that matches the commitment binds", () => {
  const commitment = { hash: hashBrief(BRIEF), source: "task_brief_bound" as const, blockNumber: 10n, transactionHash: "0x" };
  const binding = bindBrief(Buffer.from(BRIEF, "utf8"), commitment);
  assert.equal(binding.status, "bound");
});

test("a brief edited by one byte does not bind", () => {
  const commitment = { hash: hashBrief(BRIEF), source: "task_brief_bound" as const, blockNumber: 10n, transactionHash: "0x" };
  const edited = BRIEF.replace("Fee module with a CLI", "Fee module with a CLI and a refund");
  const binding = bindBrief(Buffer.from(edited, "utf8"), commitment);
  assert.equal(binding.status, "unbound");
  if (binding.status === "unbound") {
    assert.equal(binding.code, "brief_unbound");
    assert.equal(binding.reason, "hash_mismatch");
    assert.equal(binding.actual, hashBrief(edited));
    assert.match(binding.detail, /committed to/);
  }
});

test("no brief at all is brief_unbound, not a silent pass", () => {
  const commitment = { hash: hashBrief(BRIEF), source: "task_created_log" as const, blockNumber: 10n, transactionHash: "0x" };
  const binding = bindBrief(undefined, commitment);
  assert.equal(binding.status, "unbound");
  if (binding.status === "unbound") assert.equal(binding.reason, "no_brief");
});

test("the commitment is read from the submission block, with no search", async () => {
  const { client, ranges } = fakeChain([
    { event: "TaskBriefBound", args: { taskId: 7n, briefHash: hashBrief(BRIEF) }, blockNumber: 500n },
  ]);
  const read = await readBriefCommitment(client, { escrow: ESCROW, taskId: 7n, submissionBlock: 500n });
  assert.equal(read.status, "found");
  if (read.status === "found") {
    assert.equal(read.commitment.source, "task_brief_bound");
    assert.equal(read.commitment.hash, hashBrief(BRIEF));
  }
  assert.deepEqual(ranges, [{ event: "TaskBriefBound", from: 500n, to: 500n }]);
});

test("a task from before the event falls back to TaskCreated, and says so", async () => {
  const { client } = fakeChain([
    { event: "TaskCreated", args: { taskId: 7n, client: ESCROW, metaHash: hashBrief(BRIEF) }, blockNumber: 995_000n },
  ]);
  // A submission at 999,000 with no TaskBriefBound beside it is a task created
  // before the event existed; its commitment is 4,000 blocks back, inside the
  // budget the search is allowed.
  const read = await readBriefCommitment(client, { escrow: ESCROW, taskId: 7n, submissionBlock: 999_000n, blockWindow: 10_000n });
  assert.equal(read.status, "found");
  if (read.status === "found") {
    assert.equal(read.commitment.source, "task_created_log");
    assert.equal(read.commitment.hash, hashBrief(BRIEF));
    assert.equal(read.commitment.blockNumber, 995_000n);
  }
});

test("a task with no reachable commitment says so, with the window it searched", async () => {
  const { client } = fakeChain([]);
  const read = await readBriefCommitment(client, { escrow: ESCROW, taskId: 7n, submissionBlock: 500n, blockWindow: 1_000n });
  assert.equal(read.status, "missing");
  if (read.status === "missing") {
    assert.equal(read.reason, "no_event");
    assert.equal(read.searchedFromBlock, 999_000n);
    assert.match(read.detail, /within 1000 blocks/);
  }
});

test("a chain that fails to answer is missing with a reason, never a fabricated commitment", async () => {
  const client: BriefLogClient = {
    getBlockNumber: async () => 1n,
    getLogs: async () => {
      throw new Error("rpc unavailable");
    },
  };
  const read = await readBriefCommitment(client, { escrow: ESCROW, taskId: 7n, submissionBlock: 1n });
  assert.equal(read.status, "missing");
  if (read.status === "missing") {
    assert.equal(read.reason, "read_failed");
    assert.match(read.detail, /rpc unavailable/);
  }
});

test("the tree channel reads the documented path, byte for byte", async () => {
  await withTree({ "covenant-brief.json": BRIEF }, (dir) => {
    const read = readBriefFromTree(dir);
    assert.ok(read);
    assert.equal(read!.path, "covenant-brief.json");
    assert.equal(hashBrief(read!.bytes), hashBrief(BRIEF));
  });
  await withTree({ "src/brief.json": BRIEF }, (dir) => {
    assert.equal(hashBrief(readBriefFromTree(dir, "src/brief.json")!.bytes), hashBrief(BRIEF));
  });
  await withTree({ "README.md": "nothing here" }, (dir) => {
    assert.equal(readBriefFromTree(dir), null);
  });
});

/**
 * The point of the whole change.
 *
 * A task commits to the brief at creation. The tree is where the bytes arrive.
 * The same verifier run is made twice: once with the brief untouched, once with
 * one word added to it. The first is scored, the second is refused as
 * brief_unbound. Nothing else about the tree differs, so the refusal can only be
 * the brief.
 */
test("a brief edited in the tree after creation is refused, not scored", async () => {
  const committed = BRIEF;
  const edited = BRIEF.replace("Fee module with a CLI", "Fee module with a CLI and a refund");
  const commitment = {
    hash: hashBrief(committed),
    source: "task_brief_bound" as const,
    blockNumber: 500n,
    transactionHash: `0x${"cd".repeat(32)}` as `0x${string}`,
  };

  await withTree(
    {
      "package.json": JSON.stringify({ name: "fee", type: "module", scripts: { test: "node --test" } }),
      "src/fee.js": "export function compute_fee(amount) {\n  return Math.floor(amount / 100);\n}\n",
      "test/fee.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { compute_fee } from '../src/fee.js';\ntest('fee', () => assert.equal(compute_fee(1000), 10));\n",
      // The brief the client committed to, delivered in the tree as written.
      "covenant-brief.json": committed,
    },
    async (dir) => {
      const honest = await scoreRepository(dir, { brief: readBriefFromTree(dir)!.bytes, briefCommitment: commitment });
      assert.notEqual(honest.refusalCode, "brief_unbound");

      // One word added to the brief, nothing else touched.
      writeFileSync(join(dir, "covenant-brief.json"), edited);
      const tampered = await scoreRepository(dir, { brief: readBriefFromTree(dir)!.bytes, briefCommitment: commitment });
      assert.equal(tampered.refusalCode, "brief_unbound");
      assert.equal(tampered.band, "inconclusive");
      assert.equal(tampered.gates.length, 0, "a refusal is not a verdict: no gate was scored");
      assert.match(tampered.summary, /brief_unbound|committed to/);
      assert.equal(tampered.metrics.brief_commitment, commitment.hash);
      assert.equal(tampered.metrics.brief_actual, hashBrief(edited));
    }
  );
});

test("a run with no commitment claims nothing about a brief", async () => {
  // The calibration corpus and a bare `verify <repo>` are not judging a task, so
  // there is nothing to bind and no refusal to make.
  await withTree({ "README.md": "# a tree with no task behind it\n" }, async (dir) => {
    const result = await scoreRepository(dir, {});
    assert.notEqual(result.refusalCode, "brief_unbound");
  });
});
