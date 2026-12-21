/**
 * Calldata assertions for the V5 methods added with the verdict gate.
 *
 * A test that only checks `functionName` passes just as happily when the ABI in
 * the bundle is the wrong one, when the selector is not the one the contract
 * exposes, or when two arguments of the same type are swapped. These tests
 * therefore build the calldata the SDK actually hands to viem and check:
 *
 *   1. the 4-byte selector equals keccak256 of the contract's canonical
 *      signature, so a renamed or mistyped function fails;
 *   2. the function is present in the shipped ABI with that signature;
 *   3. decoding the calldata returns each argument in the contract's declared
 *      position, so a swapped argument fails.
 */
import { describe, it, expect, vi } from "vitest";
import { keccak256, toBytes, encodeFunctionData, decodeFunctionData, type Address, type PublicClient, type WalletClient } from "viem";
import { CovenantSDK, CovenantSDKV5, TaskStatusEnum, TASK_STATUS_V5, DisputeRuling } from "../src/index.js";
import CovenantEscrowABI from "../src/contracts/CovenantEscrow.json" with { type: "json" };
import CovenantIdentityABI from "../src/contracts/CovenantIdentity.json" with { type: "json" };
import CovenantArbitrationABI from "../src/contracts/CovenantArbitration.json" with { type: "json" };
import { BASE_SEPOLIA_ADDRESSES } from "@covenant/shared-types";

const ALICE = "0x1111111111111111111111111111111111111111" as Address;
const BOB = "0x2222222222222222222222222222222222222222" as Address;
const CAP_HASH = `0x${"cd".repeat(32)}` as `0x${string}`;
const SIG = `0x${"ee".repeat(65)}` as `0x${string}`;

/** keccak256 of the canonical signature, first 4 bytes. */
function selectorOf(signature: string): string {
  return keccak256(toBytes(signature)).slice(0, 10);
}

function fakeClients() {
  const readContract = vi.fn(async (call: { functionName: string }) => {
    void call;
    return 0n;
  });
  const writeContract = vi.fn(async (req: unknown) => {
    void req;
    return `0x${"ab".repeat(32)}`;
  });
  const account = { address: ALICE, type: "local" };
  return {
    publicClient: {
      readContract,
      waitForTransactionReceipt: vi.fn(async ({ hash }: { hash: string }) => ({ transactionHash: hash })),
      getChainId: vi.fn(async () => 84532),
    } as unknown as PublicClient,
    walletClient: { account, writeContract } as unknown as WalletClient,
    writeContract,
  };
}

type Captured = {
  address: Address;
  abi: readonly unknown[];
  functionName: string;
  args: readonly unknown[];
  value?: bigint;
};

async function capture(
  call: (sdk: CovenantSDK | CovenantSDKV5) => Promise<unknown>,
  V5 = false,
): Promise<Captured> {
  const { publicClient, walletClient, writeContract } = fakeClients();
  const sdk = V5
    ? new CovenantSDKV5({ chainId: 84532, publicClient, walletClient })
    : new CovenantSDK({ chainId: 84532, publicClient, walletClient });
  await call(sdk);
  expect(writeContract).toHaveBeenCalledTimes(1);
  return writeContract.mock.calls[0][0] as unknown as Captured;
}

/** The shipped ABI must expose this exact signature. */
function abiHasSignature(abi: readonly unknown[], signature: string): boolean {
  const name = signature.slice(0, signature.indexOf("("));
  const args = signature.slice(signature.indexOf("(") + 1, -1);
  const types = args === "" ? [] : args.split(",");
  return abi.some((entry) => {
    const e = entry as { type?: string; name?: string; inputs?: { type: string }[] };
    if (e.type !== "function" || e.name !== name) return false;
    const inputs = e.inputs ?? [];
    return inputs.length === types.length && inputs.every((i, idx) => i.type === types[idx]);
  });
}

/**
 * Assert the captured write is exactly this contract function, with the
 * arguments in the order the contract declares them.
 */
function expectCall(
  request: Captured,
  abi: readonly unknown[],
  signature: string,
  expectedArgs: readonly unknown[],
  expectedAddress: Address,
) {
  expect(request.address).toBe(expectedAddress);
  expect(request.functionName).toBe(signature.slice(0, signature.indexOf("(")));

  // 1. the ABI really carries this signature
  expect(abiHasSignature(abi, signature), `ABI is missing ${signature}`).toBe(true);

  // 2. the selector is the contract's, not something the SDK made up
  const calldata = encodeFunctionData({
    abi: abi as never,
    functionName: request.functionName as never,
    args: request.args as never,
  });
  expect(calldata.slice(0, 10)).toBe(selectorOf(signature));

  // 3. every argument sits in its declared position
  const decoded = decodeFunctionData({ abi: abi as never, data: calldata as `0x${string}` });
  // viem returns undefined for a zero-argument function.
  expect(decoded.args ?? []).toEqual(expectedArgs);
}

const escrowAbi = CovenantEscrowABI.abi as readonly unknown[];
const identityAbi = CovenantIdentityABI.abi as readonly unknown[];
const arbitrationAbi = CovenantArbitrationABI.abi as readonly unknown[];

describe("CovenantEscrow calldata", () => {
  it("claimVerifiedTask takes the task id alone", async () => {
    const request = await capture((sdk) => (sdk as CovenantSDK).claimVerifiedTask(7n));
    expectCall(request, escrowAbi, "claimVerifiedTask(uint256)", [7n], BASE_SEPOLIA_ADDRESSES.CovenantEscrow);
  });

  it("refundExpiredTask takes the task id alone", async () => {
    const request = await capture((sdk) => (sdk as CovenantSDK).refundExpiredTask(9n));
    expectCall(request, escrowAbi, "refundExpiredTask(uint256)", [9n], BASE_SEPOLIA_ADDRESSES.CovenantEscrow);
  });

  it("settleDisputedTask keeps taskId before clientBps", async () => {
    // Different magnitudes on purpose: swapping them would decode as (7500, 42)
    // and fail the position assertion below.
    const request = await capture((sdk) => (sdk as CovenantSDK).settleDisputedTask(42n, 7500));
    expectCall(
      request,
      escrowAbi,
      "settleDisputedTask(uint256,uint16)",
      [42n, 7500],
      BASE_SEPOLIA_ADDRESSES.CovenantEscrow,
    );
  });

  it("submitVerdict keeps the contract's argument order", async () => {
    const request = await capture((sdk) =>
      (sdk as CovenantSDK).submitVerdict(3n, 85, 11n, 1_700_000_000n, SIG),
    );
    expectCall(
      request,
      escrowAbi,
      "submitVerdict(uint256,uint16,uint256,uint64,bytes)",
      [3n, 85, 11n, 1_700_000_000n, SIG],
      BASE_SEPOLIA_ADDRESSES.CovenantEscrow,
    );
  });

  it("completeTask passes the task id and the client signature", async () => {
    const request = await capture((sdk) => (sdk as CovenantSDK).completeTask(5n, SIG));
    expectCall(
      request,
      escrowAbi,
      "completeTask(uint256,bytes)",
      [5n, SIG],
      BASE_SEPOLIA_ADDRESSES.CovenantEscrow,
    );
  });
});

describe("CovenantIdentity calldata", () => {
  it("withdrawStake takes the amount", async () => {
    const request = await capture((sdk) => (sdk as CovenantSDK).withdrawStake(10n ** 15n));
    expectCall(request, identityAbi, "withdrawStake(uint96)", [10n ** 15n], BASE_SEPOLIA_ADDRESSES.CovenantIdentity);
  });

  it("increaseStake sends no args and attaches the amount as value", async () => {
    const request = await capture((sdk) => (sdk as CovenantSDK).increaseStake(10n ** 15n));
    expectCall(request, identityAbi, "increaseStake()", [], BASE_SEPOLIA_ADDRESSES.CovenantIdentity);
    expect(request.value).toBe(10n ** 15n);
  });

  it("grantCapability keeps agent, hash, expiry, valueLimit in order", async () => {
    const request = await capture((sdk) =>
      (sdk as CovenantSDK).grantCapability(BOB, CAP_HASH, 1_900_000_000, 500n),
    );
    expectCall(
      request,
      identityAbi,
      "grantCapability(address,bytes32,uint32,uint128)",
      [BOB, CAP_HASH, 1_900_000_000, 500n],
      BASE_SEPOLIA_ADDRESSES.CovenantIdentity,
    );
  });
});

describe("CovenantArbitration calldata", () => {
  it("voidDispute takes the dispute id", async () => {
    const request = await capture((sdk) => (sdk as CovenantSDKV5).voidDispute(4n), true);
    expectCall(
      request,
      arbitrationAbi,
      "voidDispute(uint256)",
      [4n],
      BASE_SEPOLIA_ADDRESSES.CovenantArbitration,
    );
  });

  it("settleDispute takes the dispute id", async () => {
    const request = await capture((sdk) => (sdk as CovenantSDKV5).settleDispute(6n), true);
    expectCall(
      request,
      arbitrationAbi,
      "settleDispute(uint256)",
      [6n],
      BASE_SEPOLIA_ADDRESSES.CovenantArbitration,
    );
  });
});

describe("V5 records decode correctly", () => {
  it("getVerdict carries the threshold it was judged against", async () => {
    // getVerdict is read as raw bytes rather than through the shipped ABI, because
    // the struct's arity depends on which escrow implementation is behind the
    // proxy. Five words is the shape the live escrow answers.
    const fiveWords = ("0x" +
      BigInt(85).toString(16).padStart(64, "0") +
      BigInt(1_700_000_000).toString(16).padStart(64, "0") +
      BigInt(3).toString(16).padStart(64, "0") +
      "11".repeat(32) +
      BigInt(70).toString(16).padStart(64, "0")) as `0x${string}`;
    const call = vi.fn(async () => ({ data: fiveWords }));
    const sdk = new CovenantSDK({
      chainId: 84532,
      publicClient: { call } as unknown as PublicClient,
    });
    const verdict = await sdk.getVerdict(1n);
    expect(verdict.score).toBe(85);
    expect(verdict.nonce).toBe(3n);
    expect(verdict.threshold).toBe(70);
    expect(verdict.issuedAt).toBe(1_700_000_000n);
  });

  it("a Settled task decodes as Settled, not as another status", async () => {
    const readContract = vi.fn(async () => [
      ALICE,
      BOB,
      10n ** 17n,
      1_800_000_000n,
      8, // Settled
      1,
      `0x${"22".repeat(32)}`,
    ]);
    const sdk = new CovenantSDK({
      chainId: 84532,
      publicClient: { readContract } as unknown as PublicClient,
    });
    const task = await sdk.getTask(1n);
    expect(task.status).toBe("Settled");
    expect(sdk.taskStatusOf(task)).toBe(TaskStatusEnum.Settled);
  });

  it("every V5 status maps to its own name", () => {
    // The old map was shifted by one slot, so this table is the regression.
    expect(TASK_STATUS_V5).toEqual([
      "None",
      "Created",
      "Funded",
      "Submitted",
      "Disputed",
      "Completed",
      "Failed",
      "Cancelled",
      "Settled",
    ]);
    expect(TaskStatusEnum.Settled).toBe(8);
    expect(DisputeRuling.Split).toBe(3);
  });

  it("disputeRecord names the ruling and the split", async () => {
    const readContract = vi.fn(async () => [
      12n,
      ALICE,
      3, // Split
      4000, // worker's share
      1_700_000_500,
      `0x${"33".repeat(32)}`,
      10n,
      20n,
      true,
    ]);
    const sdk = new CovenantSDKV5({
      chainId: 84532,
      publicClient: { readContract } as unknown as PublicClient,
    });
    const d = await sdk.disputeRecord(2n);
    expect(d.ruling).toBe(DisputeRuling.Split);
    expect(d.workerSplitBps).toBe(4000);
    expect(d.clientStake).toBe(10n);
    expect(d.workerStake).toBe(20n);
    expect(d.settled).toBe(true);
  });
});
