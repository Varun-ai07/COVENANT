/**
 * CovenantEscrow.getTask returns
 *   (client, worker, amount, deadline, status, disputeCount, metaHash)
 * and viem decodes it positionally. These tests pin the mapping.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { decodeTaskRecord, setQuietMode, TASK_STATUS } from "../src/utils.js";
import { printTaskRecord } from "../src/commands/task.js";

const CLIENT = "0xcccc111111111111111111111111111111111111";
const WORKER = "0xdddd222222222222222222222222222222222222";
const META = `0x${"cd".repeat(32)}`;

// status 3 = Submitted, disputeCount 2 — both differ from neighbouring fields
const TUPLE = [
  CLIENT, // 0 client
  WORKER, // 1 worker
  500_000_000_000_000_000n, // 2 amount (0.5 ETH)
  1_700_000_000, // 3 deadline
  3, // 4 status
  2, // 5 disputeCount
  META, // 6 metaHash
];

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" ").trim());
  });
  setQuietMode(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  setQuietMode(false);
});

describe("decodeTaskRecord", () => {
  it("maps every field of the escrow tuple by position", () => {
    const task = decodeTaskRecord(TUPLE)!;
    expect(task.client).toBe(CLIENT);
    expect(task.worker).toBe(WORKER);
    expect(task.amount).toBe(500_000_000_000_000_000n);
    expect(task.deadline).toBe(1_700_000_000);
    expect(task.status).toBe(3);
    expect(task.disputeCount).toBe(2);
    expect(task.metaHash).toBe(META);
  });

  it("does not read the status as the meta hash", () => {
    // The old code printed data[4] (status) as the meta hash and data[5]
    // (dispute count) as the status.
    const task = decodeTaskRecord(TUPLE)!;
    expect(task.metaHash).not.toBe("3");
    expect(TASK_STATUS[task.status]).toBe("Submitted");
    // disputeCount is 2, which is a count and not a status: in V5 index 2 is
    // Funded, so reading the count through TASK_STATUS cannot look like a
    // status the way the old "InProgress" label did.
    expect(task.disputeCount).toBe(2);
    expect(TASK_STATUS[task.disputeCount]).not.toBe(TASK_STATUS[task.status]);
  });

  it("returns null for a value that is not a task record", () => {
    expect(decodeTaskRecord(undefined)).toBeNull();
    expect(decodeTaskRecord([CLIENT, WORKER])).toBeNull();
    expect(decodeTaskRecord({})).toBeNull();
  });
});

describe("what `covenant task get` prints", () => {
  it("prints the decoded values", () => {
    printTaskRecord(decodeTaskRecord(TUPLE)!);
    expect(lines).toEqual([
      "0xcccc...1111",
      "0xdddd...2222",
      "0.5 ETH",
      "2023-11-14 22:13:20 UTC",
      "Submitted",
      "2",
      META,
    ]);
  });
});
