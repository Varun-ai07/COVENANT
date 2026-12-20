import { describe, it, expect } from "vitest";
import { encodeAbiParameters, encodeEventTopics, decodeEventLog, keccak256, toHex, parseAbi } from "viem";
import { describeReputationChange, reasonLabel, slashFromRelease } from "../src/slash-signal.js";
import { agentRegistryAbi } from "../src/abis.js";

/**
 * The two signals a monitor needs for a stake that can be taken away, and what
 * each one actually means on V5.
 *
 * V5 has no StakeSlashed event. A reputation penalty is a decrease on
 * ReputationUpdated carrying the reason that caused it, and a dispute stake
 * slash is only visible by comparing what a party staked with what that party
 * was paid at settlement. These tests pin both, including the decode of a log
 * produced locally, because no slash has happened on the December deployment
 * yet.
 */

const TASK_FAILED = keccak256(toHex("TASK_FAILED"));
const TASK_EXPIRED = keccak256(toHex("TASK_EXPIRED"));

describe("reputation penalties", () => {
  it("names the reason the contract wrote, without a threshold", () => {
    expect(reasonLabel(TASK_FAILED)).toBe("task failed");
    expect(reasonLabel(TASK_EXPIRED)).toBe("task expired");
    expect(reasonLabel(keccak256(toHex("SOMETHING_NEW")))).toMatch(/unrecognised reason/);
  });

  it("treats any decrease as a penalty and any increase as not one", () => {
    const down = describeReputationChange(500n, 450n, -50n, TASK_FAILED);
    expect(down.penalty).toBe(true);
    expect(down.reason).toBe("task failed");
    expect(down.delta).toBe("-50");

    const up = describeReputationChange(500n, 550n, 50n, keccak256(toHex("TASK_COMPLETED")));
    expect(up.penalty).toBe(false);
    expect(up.reason).toBe("task completed");
  });
});

describe("stake slashes", () => {
  it("counts only what a party lost against what it staked", () => {
    expect(slashFromRelease(100n, 50n)).toBe(50n);
    expect(slashFromRelease(100n, 100n)).toBe(0n);
    expect(slashFromRelease(50n, 100n)).toBe(0n);
  });

  it("shows why the totals hide the slash: the two payouts still sum to the two stakes", () => {
    const clientStake = 100n;
    const workerStake = 40n;
    const slashBps = 5000n; // STAKE_SLASH_BPS
    const slash = (clientStake * slashBps) / 10000n;
    const clientPayout = clientStake - slash;
    const workerPayout = workerStake + slash;
    expect(clientPayout + workerPayout).toBe(clientStake + workerStake);
    expect(slashFromRelease(clientStake, clientPayout)).toBe(30n + 20n);
  });
});

describe("decoding a reputation penalty from a log", () => {
  it("decodes a locally produced ReputationUpdated through the same ABI the watcher uses", () => {
    // No penalty has been written on the December deployment yet, so this log is
    // produced here, encoded exactly as the contract encodes it, and decoded
    // through agentRegistryAbi - the same path a live log takes. It is a decode
    // test, not evidence about the chain.
    const abi = parseAbi([
      "event ReputationUpdated(address indexed agent, uint16 previousReputation, uint16 newReputation, int16 delta, bytes32 reason)",
    ]);
    const agent = "0x1111111111111111111111111111111111111111" as const;
    const topics = encodeEventTopics({
      abi,
      eventName: "ReputationUpdated",
      args: { agent },
    });
    const data = encodeAbiParameters(
      [{ type: "uint16" }, { type: "uint16" }, { type: "int16" }, { type: "bytes32" }],
      [500, 450, -50, TASK_FAILED]
    );

    const decoded = decodeEventLog({ abi: agentRegistryAbi as never, data, topics }) as unknown as {
      eventName: string;
      args: { previousReputation: number; newReputation: number; delta: number; reason: string };
    };

    expect(decoded.eventName).toBe("ReputationUpdated");
    const described = describeReputationChange(
      BigInt(decoded.args.previousReputation),
      BigInt(decoded.args.newReputation),
      BigInt(decoded.args.delta),
      decoded.args.reason
    );
    expect(described.penalty).toBe(true);
    expect(described.reason).toBe("task failed");
    expect(described.delta).toBe("-50");
  });
});
