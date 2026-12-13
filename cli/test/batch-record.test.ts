/**
 * ParallelTaskBatch.getBatch returns
 *   (client, totalBudget, taskIds, aggregationSpec, status, createdAt, aggregatedResultHash)
 */
import { describe, it, expect } from "vitest";
import { decodeBatchRecord } from "../src/utils.js";

const CLIENT = "0xeeee111111111111111111111111111111111111";
const SPEC = `0x${"ef".repeat(32)}`;

const TUPLE = [
  CLIENT, // 0 client
  2_000_000_000_000_000_000n, // 1 totalBudget (2 ETH)
  [1n, 2n, 3n], // 2 taskIds
  SPEC, // 3 aggregationSpec
  1, // 4 status
  1_700_000_000, // 5 createdAt
  "0x", // 6 aggregatedResultHash
];

describe("decodeBatchRecord", () => {
  it("maps every field of the batch tuple by position", () => {
    const batch = decodeBatchRecord(TUPLE)!;
    expect(batch.client).toBe(CLIENT);
    expect(batch.totalBudget).toBe(2_000_000_000_000_000_000n);
    expect(batch.taskIds).toEqual([1n, 2n, 3n]);
    expect(batch.aggregationSpec).toBe(SPEC);
    expect(batch.status).toBe(1);
    expect(batch.createdAt).toBe(1_700_000_000);
    expect(batch.aggregatedResultHash).toBe("0x");
  });

  it("keeps the budget, the task list and the spec apart", () => {
    // The old code read the budget as the task list, the task list as the spec
    // and the spec as the status.
    const batch = decodeBatchRecord(TUPLE)!;
    expect(Array.isArray(batch.taskIds)).toBe(true);
    expect(batch.taskIds.length).toBe(3);
    expect(batch.status).toBe(1);
    expect(batch.aggregationSpec).toBe(SPEC);
  });

  it("returns null for a value that is not a batch record", () => {
    expect(decodeBatchRecord(undefined)).toBeNull();
    expect(decodeBatchRecord([CLIENT])).toBeNull();
    expect(decodeBatchRecord({})).toBeNull();
  });
});
