/**
 * Reading COVENANT events the way an agent actually can.
 *
 * There is no push delivery: nothing in this package posts an event to a URL, and
 * an MCP client is a process that wakes up, calls a tool and goes back to sleep.
 * So the supported path is one call that reads the logs straight off the chain
 * for a block range the caller chooses. That works after any amount of downtime,
 * because the range comes from a number the caller stored rather than from a
 * subscription that has to have been alive.
 *
 * This module is the whole of that path: pick a range, chunk it, read the logs,
 * decode them against the shipped ABIs, and hand back what an integrator cares
 * about. The tool in tools/corven-events.ts is a thin wrapper over it.
 */
import { type AbiEvent, type Address, decodeEventLog, type PublicClient } from "viem";
import { CONTRACTS, getPublicClient, loadAbi } from "../config.js";

/** One decoded log, in a shape that survives JSON and the tool formatter. */
export interface PolledEvent {
  eventName: string;
  contract: string;
  address: string;
  blockNumber: number;
  transactionHash: string;
  logIndex: number;
  args: Record<string, unknown>;
}

/**
 * The events an integrating agent needs to follow a dispute from open to money.
 *
 * `DisputeCreated` and `TaskDisputed` are both here on purpose: the escrow emits
 * TaskDisputed when a task is frozen, and the arbitration contract emits
 * DisputeCreated for the dispute itself. An agent that only watched one of them
 * would see half the story.
 */
export const POLLED_EVENTS = [
  { name: "TaskDisputed", abiName: "TaskEscrow", addressKey: "TaskEscrow", contract: "CovenantEscrow" },
  { name: "DisputeCreated", abiName: "DisputeArbitration", addressKey: "DisputeArbitration", contract: "CovenantArbitration" },
  { name: "DisputeRuled", abiName: "DisputeArbitration", addressKey: "DisputeArbitration", contract: "CovenantArbitration" },
  { name: "RulingChallenged", abiName: "DisputeArbitration", addressKey: "DisputeArbitration", contract: "CovenantArbitration" },
  { name: "AppealResolved", abiName: "DisputeArbitration", addressKey: "DisputeArbitration", contract: "CovenantArbitration" },
  { name: "DisputeVoided", abiName: "DisputeArbitration", addressKey: "DisputeArbitration", contract: "CovenantArbitration" },
  { name: "DisputeSettled", abiName: "DisputeArbitration", addressKey: "DisputeArbitration", contract: "CovenantArbitration" },
] as const;

export const POLLED_EVENT_NAMES = POLLED_EVENTS.map((e) => e.name) as string[];

/** Blocks one poll may cover. Base Sepolia mines about 2s blocks, so this is roughly half a day. */
export const MAX_POLL_SPAN = 20_000n;

/**
 * Blocks per getLogs request, before the tool has to shrink it.
 *
 * A keyed RPC serves this happily. The public Base Sepolia endpoint refuses
 * eth_getLogs past a few hundred blocks with an HTTP 413, so the first refusal
 * halves the chunk and the size it lands on is kept for the rest of the call.
 * That is why a wide poll on the default endpoint is slow rather than broken.
 */
export const POLL_CHUNK = 5_000n;

/** The smallest chunk worth trying before a block range is reported as failed. */
const MIN_POLL_CHUNK = 1n;

/** Rulings, as the contract enumerates them. `DisputeRuled` carries the number. */
const RULING_NAMES = ["None", "ClientWins", "WorkerWins", "Split"];

interface PollSource {
  name: string;
  contract: string;
  address: Address;
  /**
   * The ABI event, typed as viem's `AbiEvent` rather than `any`.
   *
   * The difference is not cosmetic: with `any` the decode below infers its
   * return as `unknown` and every read of `eventName` or `args` fails to
   * compile against the real viem types, which is how a loosely typed decoder
   * hides the one place a decode bug would surface.
   */
  eventAbiItem: AbiEvent;
}

let _sources: PollSource[] | null = null;

/**
 * Resolve the event definitions from the same ABIs the rest of the package
 * encodes with, so a renamed event fails loudly here instead of silently
 * watching nothing. Cached: the ABIs do not change at runtime.
 */
export function pollSources(): PollSource[] {
  if (_sources) return _sources;
  const sources: PollSource[] = [];
  for (const def of POLLED_EVENTS) {
    const abi = loadAbi(def.abiName);
    // The ABI is JSON, so the shape is asserted once here, where the name lookup
    // already proves it is an event, and every use after it is typed.
    const item = abi.find((entry: any) => entry?.type === "event" && entry?.name === def.name) as AbiEvent | undefined;
    if (!item) {
      throw new Error(`the shipped ${def.abiName} ABI has no ${def.name} event, so polling cannot describe it`);
    }
    sources.push({
      name: def.name,
      contract: def.contract,
      address: (CONTRACTS as unknown as Record<string, Address>)[def.addressKey],
      eventAbiItem: item,
    });
  }
  _sources = sources;
  return sources;
}

/**
 * Turn a request into the range actually read.
 *
 * The span cap is not a nicety: a caller that has never polled before, or one
 * that stored a block from a week ago, would otherwise ask a public RPC for a
 * range it will refuse. Clamping to the most recent span and saying so is better
 * than failing, because the caller still gets the recent half of the answer.
 */
export function planPollRange(
  requestedFrom: bigint,
  latest: bigint,
  requestedTo?: bigint,
  span: bigint = MAX_POLL_SPAN,
): { fromBlock: bigint; toBlock: bigint; truncated: boolean } {
  const toBlock = requestedTo !== undefined && requestedTo < latest ? requestedTo : latest;
  if (requestedFrom > toBlock) {
    return { fromBlock: requestedFrom, toBlock, truncated: false };
  }
  if (toBlock - requestedFrom + 1n > span) {
    return { fromBlock: toBlock - span + 1n, toBlock, truncated: true };
  }
  return { fromBlock: requestedFrom, toBlock, truncated: false };
}

/** Split a range into getLogs-sized chunks, oldest first. */
export function chunkRanges(
  fromBlock: bigint,
  toBlock: bigint,
  size: bigint = POLL_CHUNK,
): Array<{ fromBlock: bigint; toBlock: bigint }> {
  const chunks: Array<{ fromBlock: bigint; toBlock: bigint }> = [];
  for (let from = fromBlock; from <= toBlock; from += size) {
    const to = from + size - 1n > toBlock ? toBlock : from + size - 1n;
    chunks.push({ fromBlock: from, toBlock: to });
  }
  return chunks;
}

function jsonSafe(value: unknown): unknown {
  if (typeof value === "bigint") return value.toString();
  if (Array.isArray(value)) return value.map(jsonSafe);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
      out[key] = jsonSafe(inner);
    }
    return out;
  }
  return value;
}

export interface PollOptions {
  fromBlock: bigint;
  toBlock?: bigint;
  /** Keep only events about this escrow task. Dispute events are resolved to their task. */
  taskId?: number;
  /** Keep only these event names. Defaults to every event in POLLED_EVENTS. */
  events?: string[];
  limit?: number;
  client?: Pick<PublicClient, "getLogs" | "getBlockNumber">;
  /** How a dispute id becomes a task id. Defaults to reading getDispute on the arbitration contract. */
  resolveTaskId?: (disputeId: bigint) => Promise<number>;
}

export interface PollResult {
  events: PolledEvent[];
  latestBlock: number;
  /** The range actually read, after the span cap. */
  fromBlock: number;
  toBlock: number;
  /** True when the requested range was longer than MAX_POLL_SPAN and the front was dropped. */
  truncated: boolean;
  /** The block to pass as fromBlock next time. */
  nextFromBlock: number;
  /** True when `limit` cut the result short, so there is more inside this range. */
  more: boolean;
  /** Ranges the RPC refused even at one block. Empty means the whole range was read. */
  failedRanges: Array<{ fromBlock: number; toBlock: number }>;
  /** True when the provider refused the first chunk size and it had to shrink. */
  shrunk: boolean;
}

/**
 * Read the dispute and task events in a block range.
 *
 * Events come back oldest first, which is the order an agent wants to replay.
 * When `limit` cuts them off, `nextFromBlock` is the block of the last event
 * returned: passing it back continues where this call stopped, at the cost of
 * repeating that block, so callers should dedupe on transactionHash + logIndex.
 */
export async function pollEvents(options: PollOptions): Promise<PollResult> {
  const client = options.client ?? getPublicClient();
  const latest = BigInt(await client.getBlockNumber());
  const range = planPollRange(options.fromBlock, latest, options.toBlock);
  const wanted = options.events && options.events.length > 0 ? new Set(options.events) : null;
  const sources = pollSources().filter((s) => !wanted || wanted.has(s.name));

  const collected: PolledEvent[] = [];
  const failedRanges: Array<{ fromBlock: number; toBlock: number }> = [];
  let shrunk = false;

  if (range.fromBlock <= range.toBlock && sources.length > 0) {
    const byAddress = new Map<string, PollSource[]>();
    for (const source of sources) {
      const key = source.address.toLowerCase();
      if (!byAddress.has(key)) byAddress.set(key, []);
      byAddress.get(key)!.push(source);
    }

    for (const [address, defs] of byAddress) {
      // Each address keeps its own chunk size: one contract can sit behind a
      // provider rule the other does not.
      let chunkSize = POLL_CHUNK;
      let from = range.fromBlock;
      while (from <= range.toBlock) {
        const to = from + chunkSize - 1n > range.toBlock ? range.toBlock : from + chunkSize - 1n;
        try {
          const logs = await client.getLogs({ address: address as Address, fromBlock: from, toBlock: to });
          for (const log of logs) {
            const decoded = decodeAgainst(log, defs);
            if (decoded) collected.push(decoded);
          }
          from = to + 1n;
        } catch {
          if (to > from && chunkSize > MIN_POLL_CHUNK) {
            // The provider refused the range. Halve it and retry the same start;
            // the smaller size then carries for the rest of this address.
            chunkSize = (to - from + 1n) / 2n;
            shrunk = true;
            continue;
          }
          failedRanges.push({ fromBlock: Number(from), toBlock: Number(to) });
          from = to + 1n;
        }
      }
    }
  }

  collected.sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);

  let events = collected;
  if (options.taskId !== undefined) {
    events = await filterByTask(events, options.taskId, options.resolveTaskId);
  }

  const limit = options.limit && options.limit > 0 ? options.limit : undefined;
  const more = limit !== undefined && events.length > limit;
  if (limit !== undefined) events = events.slice(0, limit);

  const nextFromBlock = more && events.length > 0 ? events[events.length - 1].blockNumber : Number(range.toBlock) + 1;

  return {
    events,
    latestBlock: Number(latest),
    fromBlock: Number(range.fromBlock),
    toBlock: Number(range.toBlock),
    truncated: range.truncated,
    nextFromBlock,
    more,
    failedRanges,
    shrunk,
  };
}

/** Decode one log against the event definitions for its address, or null if it is not one of ours. */
function decodeAgainst(
  log: { address: string; topics: `0x${string}`[]; data: `0x${string}`; blockNumber: bigint | null; transactionHash: string; logIndex: number | null },
  defs: PollSource[],
): PolledEvent | null {
  for (const def of defs) {
    try {
      const decoded = decodeEventLog({
        abi: [def.eventAbiItem],
        data: log.data,
        topics: log.topics as [signature: `0x${string}`, ...args: `0x${string}`[]],
      });
      // A decoder that does not throw on a topic mismatch would otherwise label
      // one event as another. Trust the name it decoded, not the one we asked for.
      if (decoded.eventName !== def.name) continue;
      const args = jsonSafe(decoded.args) as Record<string, unknown>;
      // A ruling is an enum on chain; an agent should not have to know that 2 means WorkerWins.
      if (def.name === "DisputeRuled" && args.ruling !== undefined) {
        const ruling = Number(args.ruling);
        args.rulingName = RULING_NAMES[ruling] ?? String(ruling);
      }
      return {
        eventName: def.name,
        contract: def.contract,
        address: log.address,
        blockNumber: Number(log.blockNumber ?? 0),
        transactionHash: log.transactionHash,
        // viem gives a number here; a provider adapter may give a bigint, and a
        // sort comparator that returns a bigint throws.
        logIndex: Number(log.logIndex ?? 0),
        args,
      };
    } catch {
      // Not this event; try the next definition for the address.
    }
  }
  return null;
}

/**
 * Keep the events that belong to one task.
 *
 * The escrow's own events carry taskId directly. The arbitration events carry a
 * dispute id, so each distinct one is resolved to its task through getDispute,
 * once per poll. A dispute that cannot be read is dropped rather than guessed at.
 */
async function filterByTask(
  events: PolledEvent[],
  taskId: number,
  resolveTaskId?: (disputeId: bigint) => Promise<number>,
): Promise<PolledEvent[]> {
  const resolve = resolveTaskId ?? defaultResolveTaskId;
  const known = new Map<string, number | null>();

  const out: PolledEvent[] = [];
  for (const event of events) {
    if (event.args.taskId !== undefined) {
      if (Number(event.args.taskId) === taskId) out.push(event);
      continue;
    }
    const disputeId = event.args.disputeId;
    if (disputeId === undefined) continue;
    const key = String(disputeId);
    if (!known.has(key)) {
      try {
        known.set(key, await resolve(BigInt(key)));
      } catch {
        known.set(key, null);
      }
    }
    if (known.get(key) === taskId) out.push(event);
  }
  return out;
}

async function defaultResolveTaskId(disputeId: bigint): Promise<number> {
  const abi = loadAbi("DisputeArbitration");
  const dispute = await getPublicClient().readContract({
    address: (CONTRACTS as unknown as Record<string, Address>).DisputeArbitration,
    abi,
    functionName: "getDispute",
    args: [disputeId],
  });
  return Number((dispute as { taskId: bigint }).taskId);
}
