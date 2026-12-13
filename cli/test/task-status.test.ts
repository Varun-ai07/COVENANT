/**
 * The V5 status map and deadline parsing.
 *
 * Two shipped symptoms these cover:
 *   - `task get` printed InProgress for a Funded task and Failed for a Completed
 *     one, because TASK_STATUS still held the legacy V1 order.
 *   - `--deadline 2026-12-20` became the year 2026 and the contract reverted
 *     DeadlineTooSoon, because the flag value went through parseInt().
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { TASK_STATUS, setQuietMode, setJsonMode } from "../src/utils.js";
import { parseDeadline } from "../src/commands/task.js";

let logged: string[] = [];

beforeEach(() => {
  logged = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  setJsonMode(false);
  setQuietMode(true);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("V5 task status map", () => {
  // CovenantEscrow.TaskStatus, in declaration order.
  const expected: Record<number, string> = {
    0: "None",
    1: "Created",
    2: "Funded",
    3: "Submitted",
    4: "Disputed",
    5: "Completed",
    6: "Failed",
    7: "Cancelled",
    // Appended by the contract so the older slots keep their values; a disputed
    // task closed by the arbiter ends here.
    8: "Settled",
  };

  it("maps every one of the nine on-chain values", () => {
    expect(Object.keys(TASK_STATUS).map(Number).sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
    for (const [index, name] of Object.entries(expected)) {
      expect(TASK_STATUS[Number(index)]).toBe(name);
    }
  });

  it("keeps the four values the legacy order got wrong", () => {
    // legacy: 1 Funded, 2 InProgress, 4 Completed, 5 Failed, 6 Disputed
    expect(TASK_STATUS[1]).not.toBe("Funded");
    expect(TASK_STATUS[2]).toBe("Funded");
    expect(TASK_STATUS[2]).not.toBe("InProgress");
    expect(TASK_STATUS[4]).toBe("Disputed");
    expect(TASK_STATUS[5]).toBe("Completed");
    expect(TASK_STATUS[5]).not.toBe("Failed");
    expect(TASK_STATUS[6]).toBe("Failed");
  });

  it("prints a Funded task as Funded and a Completed task as Completed", async () => {
    const { printTaskRecord } = await import("../src/commands/task.js");
    const base = {
      client: "0x1111111111111111111111111111111111111111",
      worker: "0x2222222222222222222222222222222222222222",
      amount: 1_000_000_000_000_000_000n,
      deadline: 1_800_000_000,
      disputeCount: 0,
      metaHash: "0x" + "00".repeat(32),
    };

    logged = [];
    printTaskRecord({ ...base, status: 2 });
    expect(logged.some((line) => line.includes("Funded"))).toBe(true);
    expect(logged.some((line) => line.includes("InProgress"))).toBe(false);

    logged = [];
    printTaskRecord({ ...base, status: 5 });
    expect(logged.some((line) => line.includes("Completed"))).toBe(true);
    expect(logged.some((line) => line.includes("Failed"))).toBe(false);
  });
});

describe("deadline parsing", () => {
  it("passes a unix timestamp through unchanged", () => {
    expect(parseDeadline("1800000000")).toBe(1_800_000_000);
  });

  it("reads a calendar date as that date, not as a year", () => {
    const parsed = parseDeadline("2026-12-20", 1_766_000_000);
    expect(parsed).toBe(Date.UTC(2026, 11, 20) / 1000);
    expect(parsed).not.toBe(2026);
  });

  it("accepts an ISO timestamp with a time", () => {
    expect(parseDeadline("2026-12-20T18:00:00Z", 1_766_000_000)).toBe(
      Date.UTC(2026, 11, 20, 18) / 1000
    );
  });

  it("rejects a date in the past", () => {
    expect(() => parseDeadline("2020-01-01", 1_766_000_000)).toThrow(/past/);
  });

  it("rejects input that is not a date or a timestamp", () => {
    expect(() => parseDeadline("next tuesday", 1_766_000_000)).toThrow(/Invalid deadline/);
    expect(() => parseDeadline("", 1_766_000_000)).toThrow(/required/);
  });
});
