/**
 * The brief, bound to the task.
 *
 * COVENANT's claim is that work is judged against what was asked for. That
 * requires two things the escrow alone never gave: a commitment to the brief's
 * *bytes* rather than to the pointer string a client typed, and a way for a
 * verifier to reach that commitment after the submission overwrote it.
 *
 * The contract half is `TaskBriefBound(taskId, briefHash)`, emitted in the
 * submission block immediately before `submitWork` writes the attestation hash
 * over `task.metaHash`. The block is one the verifier already has - it is where
 * the SubmissionAttested log it just read lives - so reading the commitment is
 * one filtered `getLogs` over a single block, with no search and no budget.
 *
 * Tasks created before that event existed keep only their `TaskCreated` log, in
 * the creation block. That is still a commitment to the same value, and it is
 * still reachable by walking blocks backwards, which is what the reconciliation
 * pass already does for submissions. The walk is bounded by
 * `COVENANT_RECONCILE_BLOCK_WINDOW` (200,000 blocks by default, about four and a
 * half days of Base's two-second blocks), so a task older than the window has a
 * commitment this reader cannot reach - and it says so by name instead of
 * pretending the task has none. Which path was taken is part of the answer, not
 * a log line: `task_brief_bound` is the current escrow, `task_created_log` is a
 * task from before the upgrade.
 *
 * The bytes themselves travel by whatever channel the caller has - a file in the
 * delivered tree, a path on the verifier's host, an IPFS fetch, a string handed
 * in by hand. The channel does not matter and is not trusted: `bindBrief` hashes
 * the bytes it was given and compares them to the on-chain value, so a worker
 * who edits the brief after the task was created fails the comparison instead of
 * passing it.
 */
import { readFileSync, statSync } from "fs";
import { isAbsolute, join } from "path";
import { keccak256, toBytes } from "viem";

/** Which on-chain record a commitment was read from. */
export type BriefCommitmentSource = "task_brief_bound" | "task_created_log";

export interface BriefCommitment {
  /** The value the client committed to: keccak256 of the brief's bytes. */
  hash: `0x${string}`;
  source: BriefCommitmentSource;
  blockNumber: bigint;
  transactionHash: string;
}

/** The subset of a viem public client this module needs, so a test can stand in. */
export interface BriefLogClient {
  getBlockNumber(): Promise<bigint>;
  getLogs(args: {
    address: `0x${string}`;
    event: unknown;
    args?: Record<string, unknown>;
    fromBlock: bigint;
    toBlock: bigint;
  }): Promise<Array<{ args: Record<string, unknown>; blockNumber: bigint; transactionHash: string }>>;
}

export const TASK_BRIEF_BOUND_EVENT = {
  type: "event",
  name: "TaskBriefBound",
  inputs: [
    { name: "taskId", type: "uint256", indexed: true },
    { name: "briefHash", type: "bytes32", indexed: false },
  ],
} as const;

export const TASK_CREATED_EVENT = {
  type: "event",
  name: "TaskCreated",
  inputs: [
    { name: "taskId", type: "uint256", indexed: true },
    { name: "client", type: "address", indexed: true },
    { name: "metaHash", type: "bytes32", indexed: false },
  ],
} as const;

/**
 * keccak256 over the brief's own bytes.
 *
 * Not over a CID, not over a URL, not over a re-serialised object: over exactly
 * the bytes the client wrote. Anything else commits to a pointer or to a
 * formatting choice, and neither can be compared to the document a verifier is
 * handed.
 */
export function hashBrief(bytes: string | Uint8Array): `0x${string}` {
  return keccak256(typeof bytes === "string" ? toBytes(bytes) : bytes);
}

export type BriefBinding =
  | { status: "bound"; hash: `0x${string}`; commitment: BriefCommitment }
  | {
      status: "unbound";
      code: "brief_unbound";
      /** Why the bytes could not be bound. Never a score: a refusal. */
      reason: "no_brief" | "hash_mismatch";
      detail: string;
      commitment: BriefCommitment;
      /** What the bytes that were handed in actually hash to. */
      actual?: `0x${string}`;
    };

/**
 * Compare the brief a caller was handed to the commitment the chain holds.
 *
 * The comparison is the whole point: the tree is a delivery channel, not a
 * source of truth. A brief that was edited after creation hashes to something
 * else, and there is no path from "the bytes I have" to "the bytes the client
 * committed to" that does not go through this equality.
 */
export function bindBrief(bytes: string | Uint8Array | null | undefined, commitment: BriefCommitment): BriefBinding {
  if (bytes === null || bytes === undefined || (typeof bytes === "string" && bytes.length === 0)) {
    return {
      status: "unbound",
      code: "brief_unbound",
      reason: "no_brief",
      detail:
        `the task committed to brief ${commitment.hash} (${commitment.source}, block ${commitment.blockNumber}), ` +
        `and no brief was handed to the verifier to compare against it`,
      commitment,
    };
  }
  const actual = hashBrief(bytes);
  if (actual.toLowerCase() !== commitment.hash.toLowerCase()) {
    return {
      status: "unbound",
      code: "brief_unbound",
      reason: "hash_mismatch",
      detail:
        `the brief handed to the verifier hashes to ${actual}, but the task committed to ${commitment.hash} ` +
        `(${commitment.source}, block ${commitment.blockNumber}); the brief is not the one the task was created with`,
      commitment,
      actual,
    };
  }
  return { status: "bound", hash: actual, commitment };
}

export type BriefCommitmentRead =
  | { status: "found"; commitment: BriefCommitment }
  | {
      status: "missing";
      reason: "no_event" | "read_failed";
      detail: string;
      /** How far back the fallback search was allowed to look, when it ran. */
      searchedFromBlock?: bigint;
    };

export interface ReadCommitmentOptions {
  escrow: `0x${string}`;
  taskId: bigint | number;
  /**
   * The block the submission was mined in, when the caller knows it. The event
   * is read from that block alone; without it the fallback search is the only
   * path, and it is the expensive one.
   */
  submissionBlock?: bigint;
  /** How far back the TaskCreated fallback may look. Defaults to the reconcile window. */
  blockWindow?: bigint;
}

/** The block budget the fallback search uses; the same knob the reconcile pass reads. */
export function briefSearchWindow(): bigint {
  return BigInt(process.env.COVENANT_RECONCILE_BLOCK_WINDOW ?? 200_000);
}

/**
 * Find the commitment for a task.
 *
 * Order matters and is the documented behaviour:
 *   1. `TaskBriefBound` in the submission block - current escrow, no search.
 *   2. `TaskCreated` by bounded backward walk - a task from before the upgrade.
 *   3. neither - say so, with the window that was searched, so a caller can tell
 *      "this task predates the event and is outside the budget" from "this task
 *      has no commitment at all".
 */
export async function readBriefCommitment(
  client: BriefLogClient,
  options: ReadCommitmentOptions
): Promise<BriefCommitmentRead> {
  const taskId = BigInt(options.taskId);
  const window = options.blockWindow ?? briefSearchWindow();

  try {
    if (options.submissionBlock !== undefined) {
      const bound = await client.getLogs({
        address: options.escrow,
        event: TASK_BRIEF_BOUND_EVENT,
        args: { taskId },
        fromBlock: options.submissionBlock,
        toBlock: options.submissionBlock,
      });
      if (bound.length > 0) {
        return {
          status: "found",
          commitment: {
            hash: bound[0].args.briefHash as `0x${string}`,
            source: "task_brief_bound",
            blockNumber: bound[0].blockNumber,
            transactionHash: bound[0].transactionHash,
          },
        };
      }
    }

    // Pre-upgrade path. The escrow that emitted no TaskBriefBound still wrote the
    // commitment into TaskCreated, and this is the only place it survives.
    const tip = await client.getBlockNumber();
    const floor = tip > window ? tip - window : 0n;
    const CHUNK = 50_000n;
    let to = tip;
    while (to >= floor) {
      const from = to > CHUNK && to - CHUNK > floor ? to - CHUNK : floor;
      const created = await client.getLogs({
        address: options.escrow,
        event: TASK_CREATED_EVENT,
        args: { taskId },
        fromBlock: from,
        toBlock: to,
      });
      if (created.length > 0) {
        return {
          status: "found",
          commitment: {
            hash: created[0].args.metaHash as `0x${string}`,
            source: "task_created_log",
            blockNumber: created[0].blockNumber,
            transactionHash: created[0].transactionHash,
          },
        };
      }
      if (from === floor) break;
      to = from;
    }
    return {
      status: "missing",
      reason: "no_event",
      detail:
        `no TaskBriefBound log at the submission block and no TaskCreated log for task ${taskId} ` +
        `within ${window} blocks of the tip (searched down to block ${floor})`,
      searchedFromBlock: floor,
    };
  } catch (e) {
    return {
      status: "missing",
      reason: "read_failed",
      detail: `the commitment could not be read: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/**
 * Paths a brief may be delivered at inside a submitted tree.
 *
 * A tree is one channel among several, and a documented one: the worker has the
 * brief because the client gave it to them, so committing it beside the work is
 * the least surprising way to hand it to a verifier. The path is fixed so a
 * verifier on another machine looks in the same place, and `COVENANT_BRIEF_PATH`
 * overrides it for a caller who keeps the brief elsewhere.
 *
 * Not `.covenant/`: that directory is on the verifier's list of paths a
 * deliverable may not ship (it is where the worker's own keys live), so a tree
 * that carried its brief there would be refused for shipping it before the brief
 * was ever hashed.
 */
export const BRIEF_TREE_PATHS = ["covenant-brief.json"] as const;

export interface BriefFromTree {
  bytes: Buffer;
  /** Where it was read from: an absolute path, or a path relative to the tree. */
  path: string;
}

/**
 * Read the brief out of a tree, byte for byte.
 *
 * `Buffer`, not a decoded string, because the commitment is over the bytes: a
 * re-encoding on the way in would make an untouched brief fail its own hash.
 */
export function readBriefFromTree(dir: string, explicitPath?: string): BriefFromTree | null {
  const candidates = explicitPath ? [explicitPath] : [...BRIEF_TREE_PATHS];
  for (const candidate of candidates) {
    const full = isAbsolute(candidate) ? candidate : join(dir, candidate);
    try {
      if (!statSync(full).isFile()) continue;
      return { bytes: readFileSync(full), path: isAbsolute(candidate) ? candidate : candidate };
    } catch {
      continue;
    }
  }
  return null;
}

/** One line for a report: which path the commitment came from, and from where. */
export function describeCommitment(commitment: BriefCommitment): string {
  return commitment.source === "task_brief_bound"
    ? `TaskBriefBound at block ${commitment.blockNumber}`
    : `TaskCreated at block ${commitment.blockNumber} (task predates the brief-commitment event)`;
}
