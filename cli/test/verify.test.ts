/**
 * The completion verdict.
 *
 * CovenantEscrow.completeTask recovers a signer from
 *   keccak256(abi.encodePacked(taskId, block.chainid, address(this)))
 * read as an EIP-191 personal message, and requires that signer to be the task
 * client. These tests pin that shape offline and pin the refusal text the CLI
 * shows instead of sending an empty signature.
 */
import { describe, it, expect } from "vitest";
import { keccak256, encodePacked, verifyMessage, type Address } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  completionDigest,
  describeCompletionGate,
  STATUS_SUBMITTED,
} from "../src/commands/verify.js";
import type { TaskRecord } from "../src/utils.js";

const ESCROW = "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9" as Address;
const CLIENT_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const CLIENT = privateKeyToAccount(CLIENT_KEY).address;
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;

const TASK: TaskRecord = {
  client: CLIENT,
  worker: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  amount: 20_000_000_000_000_000n,
  deadline: 1_800_000_000,
  status: STATUS_SUBMITTED,
  disputeCount: 0,
  metaHash: `0x${"ab".repeat(32)}`,
};

describe("completion digest", () => {
  it("is the packed (taskId, chainId, escrow) hash the contract builds", () => {
    const digest = completionDigest(7n, 31337, ESCROW);
    const expected = keccak256(
      encodePacked(["uint256", "uint256", "address"], [7n, 31337n, ESCROW])
    );
    expect(digest).toBe(expected);
  });

  it("changes with the task id, the chain and the escrow address", () => {
    const base = completionDigest(7n, 31337, ESCROW);
    expect(completionDigest(8n, 31337, ESCROW)).not.toBe(base);
    expect(completionDigest(7n, 84532, ESCROW)).not.toBe(base);
    expect(
      completionDigest(7n, 31337, "0x0000000000000000000000000000000000000001")
    ).not.toBe(base);
  });

  it("signs as an EIP-191 personal message over the digest", async () => {
    // This is the round trip the contract does: toEthSignedMessageHash(digest)
    // then ecrecover. viem's verifyMessage applies the same prefix.
    const account = privateKeyToAccount(CLIENT_KEY);
    const digest = completionDigest(1n, 31337, ESCROW);
    const signature = await account.signMessage({ message: { raw: digest } });

    expect(await verifyMessage({ address: CLIENT, message: { raw: digest }, signature })).toBe(true);
    expect(
      await verifyMessage({
        address: OTHER,
        message: { raw: digest },
        signature,
      })
    ).toBe(false);

    // and it is not the same as signing the raw hash without the prefix
    expect(
      await verifyMessage({ address: CLIENT, message: digest, signature })
    ).toBe(false);
  });
});

describe("completion gate", () => {
  it("allows the client to complete a submitted task", () => {
    expect(describeCompletionGate(TASK, CLIENT, 1n)).toEqual({ ok: true });
  });

  it("refuses an unknown task", () => {
    const check = describeCompletionGate(null, CLIENT, 99n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("no task #99");
    expect(check.next).toContain("covenant task get");
  });

  it("refuses a task that is not Submitted and names the state", () => {
    const check = describeCompletionGate({ ...TASK, status: 2 }, CLIENT, 1n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("Funded");
    expect(check.reason).toContain("not Submitted");
    expect(check.next).toContain("covenant task submit");
  });

  it("refuses a wallet that is not the task client", () => {
    const check = describeCompletionGate(TASK, OTHER, 1n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("not the client");
    expect(check.next).toContain("client");
  });

  it("refuses when no wallet is configured", () => {
    const check = describeCompletionGate(TASK, null, 1n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("No wallet");
  });

  it("every refusal carries a next step", () => {
    const cases = [
      describeCompletionGate(null, CLIENT, 1n),
      describeCompletionGate({ ...TASK, status: 1 }, CLIENT, 1n),
      describeCompletionGate(TASK, OTHER, 1n),
      describeCompletionGate(TASK, null, 1n),
    ];
    for (const check of cases) {
      expect(check.ok).toBe(false);
      expect(check.reason).toBeTruthy();
      expect(check.next).toBeTruthy();
    }
  });
});
