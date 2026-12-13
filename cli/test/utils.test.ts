import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  shortAddr,
  toEth,
  toDate,
  printTable,
  outputResult,
  printFormattedError,
  checkSpendingCap,
  addSpent,
  getTotalSpent,
  setJsonMode,
  setQuietMode,
  isJsonMode,
  isQuietMode,
  CancellationError,
} from "../src/utils.js";
import { parseEther } from "viem";

let logged: string[] = [];

beforeEach(() => {
  logged = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => {
    logged.push(args.map(String).join(" "));
  });
  setJsonMode(false);
  setQuietMode(false);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("address formatting", () => {
  it("shortens a full address and leaves short input alone", () => {
    expect(shortAddr("0x1111111111111111111111111111111111111111")).toBe("0x1111...1111");
    expect(shortAddr("0x1234")).toBe("0x1234");
    // only a null/undefined address gets the placeholder
    expect(shortAddr("")).toBe("");
    expect(shortAddr(undefined as unknown as string)).toBe("—");
  });
});

describe("amount and timestamp formatting", () => {
  it("renders wei as ETH", () => {
    expect(toEth(1_000_000_000_000_000_000n)).toBe("1 ETH");
    expect(toEth(500_000_000_000_000_000n)).toBe("0.5 ETH");
  });

  it("renders a missing amount as zero instead of throwing", () => {
    expect(toEth(null)).toBe("0 ETH");
    expect(toEth(undefined)).toBe("0 ETH");
  });

  it("renders a unix timestamp in UTC", () => {
    expect(toDate(1_700_000_000)).toBe("2023-11-14 22:13:20 UTC");
    expect(toDate(1_700_000_000n)).toBe("2023-11-14 22:13:20 UTC");
  });

  it("shows a dash for an unset timestamp", () => {
    expect(toDate(0)).toBe("—");
    expect(toDate(0n)).toBe("—");
    expect(toDate(null)).toBe("—");
  });

  it("passes through a timestamp that is not a plausible date", () => {
    expect(toDate(1)).toBe("1");
  });
});

describe("table output", () => {
  it("prints a bordered table by default", () => {
    printTable(["Agent", "Reputation"], [["0xaaa", "12"]]);
    const out = logged.join("\n");
    expect(out).toContain("Agent");
    expect(out).toContain("Reputation");
    expect(out).toContain("0xaaa");
    expect(out).toContain("┌");
  });

  it("prints tab-separated rows in quiet mode so output stays pipeable", () => {
    setQuietMode(true);
    expect(isQuietMode()).toBe(true);
    printTable(["Agent", "Reputation"], [["0xaaa", "12"], ["0xbbb", "3"]]);
    expect(logged).toEqual(["0xaaa\t12", "0xbbb\t3"]);
  });
});

describe("json mode", () => {
  it("emits raw JSON instead of a label", () => {
    setJsonMode(true);
    expect(isJsonMode()).toBe(true);
    outputResult({ ok: true }, "should not print");
    expect(JSON.parse(logged[0])).toEqual({ ok: true });
  });

  it("prints the label when not in json mode", () => {
    outputResult({ ok: true }, "done");
    expect(logged.join()).toContain("done");
  });
});

describe("error output", () => {
  it("explains a balance failure with a fix", () => {
    printFormattedError(new Error("insufficient funds for gas"));
    const out = logged.join("\n");
    expect(out).toContain("insufficient funds for gas");
    expect(out).toContain("Wallet has insufficient ETH");
  });

  it("explains a reverted transaction", () => {
    printFormattedError(new Error("execution reverted: NotClient"));
    expect(logged.join("\n")).toContain("on-chain transaction was reverted");
  });

  it("keeps the message of a non-Error throw", () => {
    printFormattedError("boom");
    expect(logged.join("\n")).toContain("boom");
  });
});

describe("session spending cap", () => {
  it("blocks a write that would push the session over the limit", () => {
    const limit = parseEther("0.1");
    const spent = getTotalSpent();
    expect(limit - spent).toBeGreaterThan(0n);

    // a write that fits is allowed
    expect(() => checkSpendingCap(parseEther("0.01"))).not.toThrow();

    // spend up to just under the cap, then the next one over is refused
    addSpent(limit - spent - parseEther("0.005"));
    expect(() => checkSpendingCap(parseEther("0.004"))).not.toThrow();
    expect(() => checkSpendingCap(parseEther("0.01"))).toThrow(/Session spending limit reached/);
  });
});

describe("cancellation", () => {
  it("is distinguishable from a real failure", () => {
    const err = new CancellationError();
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe("CancellationError");
    expect(err.message).toMatch(/cancelled/i);
  });
});
