/**
 * The verifier verdict and the client release.
 *
 * CovenantEscrow V5.1 releases escrow only on a verdict signed by its `verifier`
 * over
 *   Verdict(uint256 taskId, address worker, bytes32 deliverableHash,
 *           uint16 score, uint256 nonce, uint64 issuedAt)
 * with domain { name: "CovenantEscrow", version: "5", chainId, verifyingContract },
 * plus the client's own EIP-191 approval. These tests pin both shapes offline and
 * pin every refusal the CLI can print.
 */
import { describe, it, expect } from "vitest";
import {
  keccak256,
  encodePacked,
  hashTypedData,
  verifyTypedData,
  verifyMessage,
  type Address,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  VERDICT_TYPES,
  verdictDomain,
  verdictDigest,
  clientApprovalDigest,
  clampScore,
  describeCompletionGate,
  STATUS_SUBMITTED,
  type VerdictState,
  type VerdictInput,
} from "../src/commands/verify.js";
import type { TaskRecord } from "../src/utils.js";

const ESCROW = "0xCf7Ed3AccA5a467e9e704C703E8D87F634fB0Fc9" as Address;
const VERIFIER_KEY = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const VERIFIER = privateKeyToAccount(VERIFIER_KEY).address;
const CLIENT = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as Address;
const OTHER = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC" as Address;
const WORKER = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" as Address;
const DELIVERABLE = `0x${"ab".repeat(32)}` as const;
const CHAIN_ID = 31337;

const VERDICT: VerdictInput = {
  taskId: 1n,
  worker: WORKER,
  deliverableHash: DELIVERABLE,
  score: 81,
  nonce: 1n,
  issuedAt: 1_797_000_000n,
};

const TASK: TaskRecord = {
  client: CLIENT,
  worker: WORKER,
  amount: 50_000_000_000_000_000n,
  deadline: 1_800_000_000,
  status: STATUS_SUBMITTED,
  disputeCount: 0,
  metaHash: DELIVERABLE,
};

function state(over: Partial<VerdictState> = {}): VerdictState {
  return {
    task: TASK,
    threshold: 70,
    verifier: VERIFIER,
    nonce: 1n,
    verdict: { score: 81, issuedAt: 1_797_000_000, nonce: 1n, deliverableHash: DELIVERABLE },
    passing: true,
    ...over,
  };
}

describe("verdict digest", () => {
  it("is EIP-712 typed data with the contract's domain and field order", () => {
    const digest = verdictDigest(VERDICT, CHAIN_ID, ESCROW);
    const expected = hashTypedData({
      domain: {
        name: "CovenantEscrow",
        version: "5",
        chainId: CHAIN_ID,
        verifyingContract: ESCROW,
      },
      types: {
        Verdict: [
          { name: "taskId", type: "uint256" },
          { name: "worker", type: "address" },
          { name: "deliverableHash", type: "bytes32" },
          { name: "score", type: "uint16" },
          { name: "nonce", type: "uint256" },
          { name: "issuedAt", type: "uint64" },
        ],
      },
      primaryType: "Verdict",
      message: VERDICT,
    });
    expect(digest).toBe(expected);
  });

  it("keeps the domain the contract initialises with", () => {
    expect(verdictDomain(CHAIN_ID, ESCROW)).toEqual({
      name: "CovenantEscrow",
      version: "5",
      chainId: CHAIN_ID,
      verifyingContract: ESCROW,
    });
    expect(VERDICT_TYPES.Verdict.map((f) => `${f.name}:${f.type}`)).toEqual([
      "taskId:uint256",
      "worker:address",
      "deliverableHash:bytes32",
      "score:uint16",
      "nonce:uint256",
      "issuedAt:uint64",
    ]);
  });

  it("binds every field, so no verdict can be replayed onto another task, worker, deliverable, score, nonce or time", () => {
    const base = verdictDigest(VERDICT, CHAIN_ID, ESCROW);
    expect(verdictDigest({ ...VERDICT, taskId: 2n }, CHAIN_ID, ESCROW)).not.toBe(base);
    expect(verdictDigest({ ...VERDICT, worker: OTHER }, CHAIN_ID, ESCROW)).not.toBe(base);
    expect(
      verdictDigest({ ...VERDICT, deliverableHash: `0x${"cd".repeat(32)}` }, CHAIN_ID, ESCROW)
    ).not.toBe(base);
    expect(verdictDigest({ ...VERDICT, score: 80 }, CHAIN_ID, ESCROW)).not.toBe(base);
    expect(verdictDigest({ ...VERDICT, nonce: 2n }, CHAIN_ID, ESCROW)).not.toBe(base);
    expect(verdictDigest({ ...VERDICT, issuedAt: 1_797_000_001n }, CHAIN_ID, ESCROW)).not.toBe(base);
    expect(verdictDigest(VERDICT, 84532, ESCROW)).not.toBe(base);
  });

  it("signs and recovers as the verifier, and only the verifier", async () => {
    const account = privateKeyToAccount(VERIFIER_KEY);
    const domain = verdictDomain(CHAIN_ID, ESCROW);
    const signature = await account.signTypedData({
      domain,
      types: VERDICT_TYPES,
      primaryType: "Verdict",
      message: VERDICT,
    });

    expect(
      await verifyTypedData({
        address: VERIFIER,
        domain,
        types: VERDICT_TYPES,
        primaryType: "Verdict",
        message: VERDICT,
        signature,
      })
    ).toBe(true);

    expect(
      await verifyTypedData({
        address: CLIENT,
        domain,
        types: VERDICT_TYPES,
        primaryType: "Verdict",
        message: VERDICT,
        signature,
      })
    ).toBe(false);

    // A tampered score no longer verifies against the same signature.
    expect(
      await verifyTypedData({
        address: VERIFIER,
        domain,
        types: VERDICT_TYPES,
        primaryType: "Verdict",
        message: { ...VERDICT, score: 99 },
        signature,
      })
    ).toBe(false);
  });
});

describe("client approval digest", () => {
  it("is the packed (taskId, chainId, escrow) hash the contract builds", () => {
    expect(clientApprovalDigest(7n, CHAIN_ID, ESCROW)).toBe(
      keccak256(encodePacked(["uint256", "uint256", "address"], [7n, BigInt(CHAIN_ID), ESCROW]))
    );
  });

  it("signs as an EIP-191 personal message over that digest", async () => {
    const account = privateKeyToAccount(VERIFIER_KEY);
    const digest = clientApprovalDigest(1n, CHAIN_ID, ESCROW);
    const signature = await account.signMessage({ message: { raw: digest } });
    expect(await verifyMessage({ address: VERIFIER, message: { raw: digest }, signature })).toBe(true);
    // the unprefixed hash does not verify, so the prefix is genuinely applied
    expect(await verifyMessage({ address: VERIFIER, message: digest, signature })).toBe(false);
  });

  it("is a different digest from the verdict", () => {
    expect(clientApprovalDigest(1n, CHAIN_ID, ESCROW)).not.toBe(verdictDigest(VERDICT, CHAIN_ID, ESCROW));
  });
});

describe("score clamping", () => {
  it("keeps scores inside the contract's 0-100 range", () => {
    expect(clampScore(81)).toBe(81);
    expect(clampScore(81.6)).toBe(82);
    expect(clampScore(-5)).toBe(0);
    expect(clampScore(101)).toBe(100);
    expect(clampScore(Number.NaN)).toBe(0);
  });
});

describe("completion gate", () => {
  it("allows the client to complete when a passing verdict is on chain", () => {
    expect(describeCompletionGate(state(), CLIENT, 1n)).toEqual({ ok: true });
  });

  it("refuses an unknown task", () => {
    const check = describeCompletionGate(state({ task: null }), CLIENT, 99n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("no task #99");
    expect(check.next).toContain("covenant task get");
  });

  it("refuses a task that is not Submitted and names the state", () => {
    const check = describeCompletionGate(state({ task: { ...TASK, status: 2 } }), CLIENT, 1n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("Funded");
    expect(check.next).toContain("covenant task submit");
  });

  it("names the missing verdict, which is the piece a CLI user cannot produce alone", () => {
    const check = describeCompletionGate(state({ verdict: null, passing: false }), CLIENT, 1n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("no verifier verdict");
    expect(check.next).toContain("covenant verify submit --task 1 --score");
  });

  it("refuses a verdict bound to a different deliverable", () => {
    const check = describeCompletionGate(
      state({
        verdict: { score: 90, issuedAt: 1, nonce: 1n, deliverableHash: `0x${"cd".repeat(32)}` },
        passing: false,
      }),
      CLIENT,
      1n
    );
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("different deliverable");
  });

  it("refuses a score below the live threshold and quotes both numbers", () => {
    const check = describeCompletionGate(
      state({ verdict: { score: 68, issuedAt: 1, nonce: 1n, deliverableHash: DELIVERABLE }, passing: false }),
      CLIENT,
      1n
    );
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("68/100");
    expect(check.reason).toContain("requires 70");
    expect(check.next).toContain("arbitration");
  });

  it("refuses a wallet that is not the client even when the verdict passes", () => {
    const check = describeCompletionGate(state(), OTHER, 1n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("is not the client");
    expect(check.next).toContain("covenant task complete 1");
  });

  it("refuses when no wallet is configured", () => {
    const check = describeCompletionGate(state(), null, 1n);
    expect(check.ok).toBe(false);
    expect(check.reason).toContain("No wallet");
  });

  it("every refusal carries a next step", () => {
    const cases = [
      describeCompletionGate(state({ task: null }), CLIENT, 1n),
      describeCompletionGate(state({ task: { ...TASK, status: 1 } }), CLIENT, 1n),
      describeCompletionGate(state({ verdict: null }), CLIENT, 1n),
      describeCompletionGate(state(), OTHER, 1n),
      describeCompletionGate(state(), null, 1n),
    ];
    for (const check of cases) {
      expect(check.ok).toBe(false);
      expect(check.reason).toBeTruthy();
      expect(check.next).toBeTruthy();
    }
  });
});
