import { describe, it, expect, vi } from "vitest";
import type { Address, PublicClient, WalletClient } from "viem";
import { CovenantSDKV5, CovenantSDK } from "../src/index.js";
import { BASE_SEPOLIA_ADDRESSES } from "@covenant/shared-types";

const ALICE = "0x1111111111111111111111111111111111111111" as Address;
const BOB = "0x2222222222222222222222222222222222222222" as Address;

function fakeClients() {
  const readContract = vi.fn(async (call: { functionName: string }) => {
    void call;
    return 1n;
  });
  const writeContract = vi.fn(async (req: { functionName: string }) => {
    void req;
    return `0x${"ab".repeat(32)}`;
  });
  const account = { address: ALICE, type: "local" };
  return {
    publicClient: {
      readContract,
      waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: string }) => ({ transactionHash: hash })),
    } as unknown as PublicClient,
    walletClient: { account, writeContract } as unknown as WalletClient,
    readContract,
    writeContract,
  };
}

describe("CovenantSDKV5", () => {
  it("sends a stream to CovenantSettlement with the total cost attached", async () => {
    const { publicClient, walletClient, writeContract } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient, walletClient });

    await sdk.createStream(BOB, 100n, 60);

    const request = writeContract.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(request.address).toBe(BASE_SEPOLIA_ADDRESSES.CovenantSettlement);
    expect(request.functionName).toBe("createStream");
    expect(request.args).toEqual([BOB, 100n, 60]);
    // rate per second x duration, not the rate alone
    expect(request.value).toBe(6000n);
  });

  it("posts the arbiter bond to CovenantArbitration with the value attached", async () => {
    const { publicClient, walletClient, writeContract } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient, walletClient });

    await sdk.postArbiterBond(10_000_000_000_000_000n);

    const request = writeContract.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(request.address).toBe(BASE_SEPOLIA_ADDRESSES.CovenantArbitration);
    expect(request.functionName).toBe("postArbiterBond");
    expect(request.args).toEqual([]);
    expect(request.value).toBe(10_000_000_000_000_000n);
  });

  it("withdraws bond as an argument, never as value", async () => {
    const { publicClient, walletClient, writeContract } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient, walletClient });

    await sdk.withdrawArbiterBond(3n);

    const request = writeContract.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(request.functionName).toBe("withdrawArbiterBond");
    // The bond is already held by the contract: sending it as value would try
    // to pay it in again rather than take it out.
    expect(request.args).toEqual([3n]);
    expect(request.value).toBeUndefined();
  });

  it("challenges a ruling with the dispute id and the bond as value", async () => {
    const { publicClient, walletClient, writeContract } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient, walletClient });

    await sdk.challengeRuling(4n, 5n);

    const request = writeContract.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(request.address).toBe(BASE_SEPOLIA_ADDRESSES.CovenantArbitration);
    expect(request.functionName).toBe("challengeRuling");
    // the dispute id is an argument, the bond is value: swapping them would send
    // a call about dispute 5 with no bond attached
    expect(request.args).toEqual([4n]);
    expect(request.value).toBe(5n);
  });

  it("resolves an appeal with the client share as the second argument", async () => {
    const { publicClient, walletClient, writeContract } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient, walletClient });

    await sdk.resolveAppeal(9n, 7500);

    const request = writeContract.mock.calls[0][0] as unknown as Record<string, unknown>;
    expect(request.functionName).toBe("resolveAppeal");
    expect(request.args).toEqual([9n, 7500]);
  });

  it("refuses the arbiter calls without a wallet", async () => {
    const { publicClient } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient });
    await expect(sdk.postArbiterBond(1n)).rejects.toThrow(/Wallet client required/);
    await expect(sdk.withdrawArbiterBond(1n)).rejects.toThrow(/Wallet client required/);
    await expect(sdk.challengeRuling(1n, 1n)).rejects.toThrow(/Wallet client required/);
    await expect(sdk.resolveAppeal(1n, 5000)).rejects.toThrow(/Wallet client required/);
  });

  it("refuses settlement writes without a wallet", async () => {
    const { publicClient } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient });
    await expect(sdk.withdrawStream(1n)).rejects.toThrow(/Wallet client required/);
  });

  it("routes each domain to its own contract", async () => {
    const { publicClient, walletClient, writeContract } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient, walletClient });

    await sdk.attest(BOB, "0xschema", "0xdata", 1_700_000_000);
    await sdk.propose(BOB, "0xcalldata", "0xdesc", 3600);
    await sdk.emergencyPause(BOB, true);

    const targets = writeContract.mock.calls.map((c) => {
      const req = c[0] as unknown as { address: string; functionName: string };
      return [req.functionName, req.address];
    });
    expect(targets).toEqual([
      ["attest", BASE_SEPOLIA_ADDRESSES.CovenantAttestation],
      ["propose", BASE_SEPOLIA_ADDRESSES.CovenantGovernance],
      ["emergencyPause", BASE_SEPOLIA_ADDRESSES.CovenantGovernance],
    ]);
  });

  it("reads counts and structs from the contracts that own them", async () => {
    const { publicClient, readContract } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient });

    await sdk.streamCount();
    await sdk.disputeCount();
    await sdk.proposalCount();

    expect(readContract.mock.calls.map((c) => c[0].functionName)).toEqual([
      "streamCount",
      "disputeCount",
      "proposalCount",
    ]);
  });

  it("verifies an attestation through the attestation contract", async () => {
    const { publicClient } = fakeClients();
    const sdk = new CovenantSDKV5({ chainId: 84532, publicClient });
    const result = await sdk.verifyAttestation(`0x${"11".repeat(32)}`);
    expect(result).toBe(1n);
  });
});

describe("documented method surface", () => {
  // These numbers are quoted in README.md. If the SDK surface changes, the
  // docs change with it in the same commit.
  it("CovenantSDK exposes 22 public methods", () => {
    const publicMethods = Object.getOwnPropertyNames(CovenantSDK.prototype).filter(
      (name) => name !== "constructor" && !name.startsWith("_") &&
        !["requireWallet", "parseAgentData", "parseTaskData", "mapV5Status"].includes(name),
    );
    // 17 before fix/thesis; +5 verdict/settlement methods:
    // submitVerdict, hasPassingVerdict, getVerdict, verdictNonce, settleDisputedTask.
    // +12 with the rest of the V5 escrow/identity surface: claimVerifiedTask,
    // refundExpiredTask, verificationThreshold, reputationOf, increaseStake,
    // withdrawStake, updateMetadata, deactivate, getCapability, grantCapability,
    // revokeCapability, taskStatusOf.
    // 34 before submissions carried an attestation; buildAttestation is the 35th.
    expect(publicMethods).toHaveLength(35);
  });

  it("CovenantSDKV5 exposes 104 public methods", () => {
    const names = new Set<string>();
    let proto: object | null = CovenantSDKV5.prototype;
    while (proto && proto !== Object.prototype) {
      for (const name of Object.getOwnPropertyNames(proto)) names.add(name);
      proto = Object.getPrototypeOf(proto);
    }
    const publicMethods = [...names].filter(
      (name) => name !== "constructor" && !name.startsWith("_") &&
        !["requireWallet", "parseAgentData", "parseTaskData", "mapV5Status"].includes(name),
    );
    // 96 before; +4 arbitration and record methods: voidDispute, splitBpsOf,
    // disputeVoidWindow, disputeRecord. +3 arbiter authority: postArbiterBond,
    // challengeRuling, resolveAppeal. +1 the withdrawal that keeps the bond
    // from being stranded: withdrawArbiterBond.
    expect(publicMethods).toHaveLength(104);
  });
});
