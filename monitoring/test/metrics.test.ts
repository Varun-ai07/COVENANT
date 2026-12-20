import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const readContract = vi.fn();

// viem is replaced at the module boundary: the collector's job is to ask the
// right questions and shape the answer, not to open a socket.
vi.mock("viem", async (importOriginal) => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: () => ({ readContract }),
  };
});

const query = vi.fn();
vi.mock("@apollo/client", () => ({
  ApolloClient: class {
    query = query;
  },
  InMemoryCache: class {},
  HttpLink: class {},
  gql: (strings: TemplateStringsArray) => strings.join(""),
}));

const {
  collectOnChainMetrics,
  collectSubgraphMetrics,
  collectAllMetrics,
  displayMetrics,
} = await import("../src/metrics-collector.js");

// The V5 view names, which is what the collector must ask for: the V2 names it
// used to call (agentCount, taskCounter, receiptCount, totalPoolBalance,
// claimCounter, disputeCounter) do not exist on the contracts deployed now.
const COUNTS: Record<string, bigint> = {
  totalAgents: 12n,
  taskCount: 40n,
  totalEscrowed: 1_500_000_000_000_000n,
  attestationCount: 33n,
  poolBalance: 2_000_000_000_000_000_000n,
  memberCount: 7n,
  claimCount: 2n,
  disputeCount: 5n,
};

beforeEach(() => {
  readContract.mockReset();
  query.mockReset();
  readContract.mockImplementation(async ({ functionName }: { functionName: string }) => {
    if (!(functionName in COUNTS)) throw new Error(`unexpected read ${functionName}`);
    return COUNTS[functionName];
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("collectOnChainMetrics", () => {
  it("reads every protocol counter and maps it onto the metrics object", async () => {
    const metrics = await collectOnChainMetrics();

    expect(readContract).toHaveBeenCalledTimes(8);
    expect(metrics.totalAgents).toBe(12n);
    expect(metrics.totalTasks).toBe(40n);
    expect(metrics.totalEscrowed).toBe(1_500_000_000_000_000n);
    expect(metrics.totalReceipts).toBe(33n);
    expect(metrics.poolBalance).toBe(2_000_000_000_000_000_000n);
    expect(metrics.memberCount).toBe(7n);
    expect(metrics.claimCount).toBe(2n);
    expect(metrics.disputeCount).toBe(5n);
    expect(metrics.tasksByStatus).toEqual({});
    expect(metrics.recent24h).toEqual({
      newTasks: 0,
      completedTasks: 0,
      newDisputes: 0,
      newClaims: 0,
    });
    expect(new Date(metrics.collectedAt).toString()).not.toBe("Invalid Date");
  });

  it("propagates a failed read instead of reporting a zero", async () => {
    readContract.mockImplementation(async () => {
      throw new Error("RPC unavailable");
    });
    await expect(collectOnChainMetrics()).rejects.toThrow(/RPC unavailable/);
  });
});

describe("collectSubgraphMetrics", () => {
  const now = Math.floor(Date.now() / 1000);

  function subgraphData() {
    return {
      data: {
        taskCreateds: [{ id: "1" }, { id: "2" }],
        taskFundeds: [{ id: "1" }],
        taskInProgress: [{ id: "1" }],
        submitteds: [{ id: "1" }],
        completeds: [{ id: "1" }],
        faileds: [],
        disputed: [],
        recentTaskCreateds: [
          { blockTimestamp: String(now - 60) },
          { blockTimestamp: String(now - 7200) },
          { blockTimestamp: String(now - 90_000) }, // older than 24h
        ],
        recentTaskCompleteds: [{ blockTimestamp: String(now - 120) }],
        disputeFileds: [{ blockTimestamp: String(now - 200_000) }],
        claimFileds: [{ blockTimestamp: String(now - 30) }],
      },
    };
  }

  it("counts tasks per status", async () => {
    query.mockResolvedValue(subgraphData());
    const metrics = await collectSubgraphMetrics();
    expect(metrics.tasksByStatus).toEqual({
      Created: 2,
      Funded: 1,
      InProgress: 1,
      Submitted: 1,
      Completed: 1,
      Failed: 0,
      Disputed: 0,
    });
  });

  it("only counts activity inside the last 24 hours", async () => {
    query.mockResolvedValue(subgraphData());
    const metrics = await collectSubgraphMetrics();
    expect(metrics.recent24h).toEqual({
      newTasks: 2, // the 25h-old entry is dropped
      completedTasks: 1,
      newDisputes: 0,
      newClaims: 1,
    });
  });

  it("degrades to on-chain-only metrics when the subgraph fails", async () => {
    query.mockRejectedValue(new Error("subgraph 502"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    const metrics = await collectSubgraphMetrics();

    expect(metrics).toEqual({});
    expect(error).toHaveBeenCalled();
    expect(String(error.mock.calls[0][0])).toContain("Subgraph query failed");
  });

  it("merges subgraph detail over the on-chain counters", async () => {
    query.mockResolvedValue(subgraphData());
    const metrics = await collectAllMetrics();
    expect(metrics.totalAgents).toBe(12n);
    expect(metrics.tasksByStatus.Created).toBe(2);
  });
});

describe("displayMetrics", () => {
  it("prints the counters with fees and pool balance in ETH", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    });

    query.mockResolvedValue({
      data: {
        taskCreateds: [], taskFundeds: [], taskInProgress: [], submitteds: [],
        completeds: [], faileds: [], disputed: [], recentTaskCreateds: [],
        recentTaskCompleteds: [], disputeFileds: [], claimFileds: [],
      },
    });
    const metrics = await collectAllMetrics();
    displayMetrics(metrics);

    const out = lines.join("\n");
    expect(out).toContain("Agents Registered     : 12");
    expect(out).toContain("Tasks Created         : 40");
    expect(out).toContain("0.0015 ETH");
    expect(out).toContain("2 ETH");
    expect(out).toContain("Insurance Members     : 7");
    expect(out).toContain("New tasks      : 0");
  });
});
