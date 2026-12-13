/**
 * The CovenantIdentity.getAgent tuple is
 *   (owner, stake, reputation, registeredAt, lastActivity, active, metadataRoot)
 * and viem decodes it positionally. These tests pin the mapping to real values
 * so an index shift cannot quietly reach the screen again.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { decodeAgentRecord, agentReputation, setQuietMode } from "../src/utils.js";
import { printAgentRecord } from "../src/commands/agent.js";

const OWNER = "0xaaaa111111111111111111111111111111111111";
const METADATA = `0x${"ab".repeat(32)}`;

// A tuple where every field is distinguishable from its neighbours.
const TUPLE = [
  OWNER, // 0 owner
  900_000_000_000_000_000n, // 1 stake (0.9 ETH)
  12, // 2 reputation
  1_700_000_000, // 3 registeredAt
  1_700_000_500, // 4 lastActivity
  true, // 5 active
  METADATA, // 6 metadataRoot
];

let lines: string[] = [];

beforeEach(() => {
  lines = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" ").trim());
  });
  setQuietMode(true); // one value per line, no banner
});

afterEach(() => {
  vi.restoreAllMocks();
  setQuietMode(false);
});

describe("decodeAgentRecord", () => {
  it("maps every field of the V5 tuple by position", () => {
    const agent = decodeAgentRecord(TUPLE);
    expect(agent).not.toBeNull();
    expect(agent!.owner).toBe(OWNER);
    expect(agent!.stake).toBe(900_000_000_000_000_000n);
    expect(agent!.reputation).toBe(12);
    expect(agent!.registeredAt).toBe(1_700_000_000);
    expect(agent!.lastActivity).toBe(1_700_000_500);
    expect(agent!.active).toBe(true);
    expect(agent!.metadataRoot).toBe(METADATA);
  });

  it("keeps stake and reputation apart when they differ", () => {
    // The old bug read index 1 as reputation, which reported stake instead.
    const agent = decodeAgentRecord([OWNER, 10n, 99, 0, 0, false, "0x"]);
    expect(agent!.reputation).toBe(99);
    expect(agent!.stake).toBe(10n);
    expect(agentReputation([OWNER, 10n, 99, 0, 0, false, "0x"])).toBe(99);
  });

  it("ranks by reputation, not by stake", () => {
    const rich = [OWNER, 1_000n, 3, 0, 0, true, "0x"]; // big stake, low reputation
    const trusted = [OWNER, 1n, 90, 0, 0, true, "0x"]; // small stake, high reputation
    const ranked = [rich, trusted].sort((a, b) => agentReputation(b) - agentReputation(a));
    expect(agentReputation(ranked[0])).toBe(90);
  });

  it("accepts a named struct as well as a tuple", () => {
    const agent = decodeAgentRecord({
      owner: OWNER,
      stake: 5n,
      reputation: 7,
      registeredAt: 1_700_000_000,
      lastActivity: 1_700_000_100,
      active: true,
      metadataRoot: METADATA,
    });
    expect(agent!.reputation).toBe(7);
    expect(agent!.stake).toBe(5n);
    expect(agent!.active).toBe(true);
  });

  it("returns null for a value that is not an agent record", () => {
    expect(decodeAgentRecord(undefined)).toBeNull();
    expect(decodeAgentRecord(null)).toBeNull();
    expect(decodeAgentRecord("0xdead")).toBeNull();
    expect(decodeAgentRecord([OWNER, 1n])).toBeNull(); // truncated tuple
    expect(decodeAgentRecord({})).toBeNull();
    expect(agentReputation(undefined)).toBe(0);
  });
});

describe("what `covenant agent get` prints", () => {
  it("prints the decoded values, not the neighbouring fields", () => {
    printAgentRecord(decodeAgentRecord(TUPLE)!);

    expect(lines).toEqual([
      "0xaaaa...1111", // owner, shortened
      "0.9 ETH", // stake, index 1
      "12", // reputation, index 2
      "2023-11-14 22:13:20 UTC", // registeredAt, index 3
      "2023-11-14 22:21:40 UTC", // lastActivity, index 4
      "Yes", // active, index 5
      METADATA, // metadataRoot, index 6
    ]);
  });

  it("shows a dash for an empty metadata root and No for an inactive agent", () => {
    printAgentRecord(decodeAgentRecord([OWNER, 1n, 0, 0, 0, false, ""])!);
    expect(lines).toContain("No");
    expect(lines[lines.length - 1]).toBe("—");
  });
});
