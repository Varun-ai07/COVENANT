import { describe, it, expect, vi } from "vitest";
import type { Address, PublicClient, WalletClient } from "viem";
import { CovenantSDK } from "../src/index.js";
import { BASE_SEPOLIA_ADDRESSES } from "@covenant/shared-types";

const ZERO = "0x0000000000000000000000000000000000000000" as Address;
const ALICE = "0x1111111111111111111111111111111111111111" as Address;
const BOB = "0x2222222222222222222222222222222222222222" as Address;
const CAROL = "0x3333333333333333333333333333333333333333" as Address;

/** Minimal public client: records every read and answers from a handler. */
function fakePublicClient(
  handler: (call: { functionName: string; args?: readonly unknown[] }) => unknown,
) {
  const readContract = vi.fn(async (call: { functionName: string; args?: readonly unknown[] }) =>
    handler(call),
  );
  const waitForTransactionReceipt = vi.fn(async ({ hash }: { hash: string }) => ({
    transactionHash: hash,
    status: "success",
    blockNumber: 42n,
  }));
  return {
    client: { readContract, waitForTransactionReceipt } as unknown as PublicClient,
    readContract,
    waitForTransactionReceipt,
  };
}

function fakeWalletClient() {
  const account = { address: ALICE, type: "local" };
  const writeContract = vi.fn(async (req: unknown) => {
    void req;
    return "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  });
  return {
    client: { account, writeContract } as unknown as WalletClient,
    writeContract,
    account,
  };
}

describe("CovenantSDK reads", () => {
  it("reads an agent from CovenantIdentity and decodes the V5 tuple", async () => {
    const { client, readContract } = fakePublicClient(() => [
      ALICE, // owner
      900n, // stake
      12n, // reputation
      1_700_000_000n, // registeredAt
      1_700_000_100n, // lastActivity
      true, // active
      "0xabc", // metadataRoot
    ]);
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });

    const agent = await sdk.getAgent(ALICE);

    expect(readContract).toHaveBeenCalledTimes(1);
    const call = readContract.mock.calls[0][0];
    expect(call.address).toBe(BASE_SEPOLIA_ADDRESSES.CovenantIdentity);
    expect(call.functionName).toBe("getAgent");
    expect(call.args).toEqual([ALICE]);

    expect(agent.walletAddress).toBe(ALICE);
    expect(agent.did).toBe(ALICE);
    expect(agent.stakedAmount).toBe(900n);
    expect(agent.reputation).toBe(12n);
    expect(agent.registeredAt).toBe(1_700_000_000n);
    expect(agent.isActive).toBe(true);
  });

  it("counts agents through totalAgents", async () => {
    const { client, readContract } = fakePublicClient(() => 7n);
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });

    await expect(sdk.getAgentCount()).resolves.toBe(7n);
    expect(readContract.mock.calls[0][0].functionName).toBe("totalAgents");
  });

  it("reports registration state", async () => {
    const { client } = fakePublicClient(() => true);
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });
    await expect(sdk.isRegistered(BOB)).resolves.toBe(true);
  });

  it("decodes every task status the escrow can return", async () => {
    // CovenantEscrow.TaskStatus, in declaration order:
    // None, Created, Funded, Submitted, Disputed, Completed, Failed, Cancelled, Settled.
    // This list used to read ["Open", "Funded", "InProgress", "Submitted",
    // "Completed", "Disputed", ...], which is the V1 order shifted by one slot:
    // it asserted that a Created task is Funded and a Completed task is Disputed,
    // so the mapping bug could never fail a test. Slot 0 is reported as "Open"
    // because no task is ever created in it.
    const statuses = ["Open", "Created", "Funded", "Submitted", "Disputed", "Completed", "Failed", "Cancelled", "Settled"];
    for (const [index, expected] of statuses.entries()) {
      const { client } = fakePublicClient(() => [ALICE, BOB, 100n, 1_700_000_000n, index, 0, "0xmeta"]);
      const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });
      const task = await sdk.getTask(1n);
      expect(task.status, `status index ${index}`).toBe(expected);
      expect(task.taskId).toBe(1n);
      expect(task.client).toBe(ALICE);
      expect(task.worker).toBe(BOB);
      expect(task.payment).toBe(100n);
      expect(task.descriptionHash).toBe("0xmeta");
    }
  });

  it("falls back to Open for a status the contract does not define", async () => {
    const { client } = fakePublicClient(() => [ALICE, BOB, 1n, 1n, 99, 0, "0x"]);
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });
    await expect(sdk.getTask(1n)).resolves.toMatchObject({ status: "Open" });
  });
});

describe("CovenantSDK.findAgents", () => {
  it("hashes the capability, skips unregistered slots and honours the filters", async () => {
    const agents = [ALICE, ZERO, BOB, CAROL];
    const { client, readContract } = fakePublicClient(({ functionName, args }) => {
      if (functionName === "totalAgents") return BigInt(agents.length);
      if (functionName === "getAllAgents") return agents[Number(args?.[0] ?? 0)];
      if (functionName === "hasCapability") return args?.[0] !== CAROL;
      if (functionName === "getAgent") {
        const who = args?.[0] as Address;
        // reputation lives at index 2 of the tuple
        return [who, 1n, who === ALICE ? 50n : 5n, 0n, 0n, true, "0x"];
      }
      throw new Error(`unexpected read ${functionName}`);
    });
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });

    const all = await sdk.findAgents("data-analysis");
    expect(all).toEqual([ALICE, BOB]);

    // the capability is passed as a zero-padded 32-byte value
    const capabilityCall = readContract.mock.calls.find((c) => c[0].functionName === "hasCapability");
    const encoded = capabilityCall?.[0].args?.[1] as string;
    expect(encoded).toMatch(/^0x[0-9a-f]{64}$/);
    const utf8 = Buffer.from("data-analysis", "utf8").toString("hex");
    expect(encoded).toBe(`0x${BigInt(`0x${utf8}`).toString().padStart(64, "0")}`);

    // minReputation drops BOB (5) but keeps ALICE (50)
    const filtered = await sdk.findAgents("data-analysis", 20);
    expect(filtered).toEqual([ALICE]);

    // limit stops the scan early
    const limited = await sdk.findAgents("data-analysis", undefined, 1);
    expect(limited).toEqual([ALICE]);
  });

  it("lists agents without the capability filter and skips empty slots", async () => {
    const agents = [ALICE, ZERO, BOB];
    const { client } = fakePublicClient(({ functionName, args }) => {
      if (functionName === "totalAgents") return BigInt(agents.length);
      if (functionName === "getAllAgents") return agents[Number(args?.[0] ?? 0)];
      throw new Error("unexpected");
    });
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });
    await expect(sdk.getAllAgents()).resolves.toEqual([ALICE, BOB]);
    await expect(sdk.getAllAgents(2)).resolves.toEqual([BOB]);
  });
});

describe("CovenantSDK writes", () => {
  const writeMethods: Array<[string, (sdk: CovenantSDK) => Promise<unknown>]> = [
    ["registerAgent", (sdk) => sdk.registerAgent(1n, "0xmeta")],
    ["createTask", (sdk) => sdk.createTask(BOB, 10n, 1_700_000_000, "0xmeta")],
    ["submitWork", (sdk) => sdk.submitWork(1n, "0xwork")],
    ["completeTask", (sdk) => sdk.completeTask(1n, "0xsig")],
    ["disputeTask", (sdk) => sdk.disputeTask(1n)],
    ["cancelTask", (sdk) => sdk.cancelTask(1n)],
    ["fundTask", (sdk) => sdk.fundTask(1n, 5n)],
    ["failTask", (sdk) => sdk.failTask(1n, "0xreason")],
  ];

  it.each(writeMethods)("%s refuses to run without a wallet client", async (_name, call) => {
    const { client, readContract } = fakePublicClient(() => 0n);
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });

    await expect(call(sdk)).rejects.toThrow(/Wallet client required/);
    expect(readContract).not.toHaveBeenCalled();
  });

  it("creates a task with the payment attached and the escrow as target", async () => {
    const { client } = fakePublicClient(() => 0n);
    const wallet = fakeWalletClient();
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client, walletClient: wallet.client });

    await sdk.createTask(BOB, 10n, 1_700_000_000, "0xmeta");

    expect(wallet.writeContract).toHaveBeenCalledTimes(1);
    const request = wallet.writeContract.mock.calls[0][0] as Record<string, unknown>;
    expect(request.address).toBe(BASE_SEPOLIA_ADDRESSES.CovenantEscrow);
    expect(request.functionName).toBe("createTask");
    expect(request.args).toEqual([BOB, 10n, 1_700_000_000, "0xmeta"]);
    expect(request.value).toBe(10n);
    expect(request.account).toBe(wallet.account);
  });

  it("sends the stake as value when registering", async () => {
    const { client } = fakePublicClient(() => 0n);
    const wallet = fakeWalletClient();
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client, walletClient: wallet.client });

    await sdk.registerAgent(42n, "0xroot");

    const request = wallet.writeContract.mock.calls[0][0] as Record<string, unknown>;
    expect(request.functionName).toBe("register");
    expect(request.args).toEqual([42n, "0xroot"]);
    expect(request.value).toBe(42n);
  });

  it("funds a task with the funded amount as value", async () => {
    const { client } = fakePublicClient(() => 0n);
    const wallet = fakeWalletClient();
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client, walletClient: wallet.client });

    await sdk.fundTask(3n, 5n);

    const request = wallet.writeContract.mock.calls[0][0] as Record<string, unknown>;
    expect(request.functionName).toBe("fundTask");
    expect(request.args).toEqual([3n]);
    expect(request.value).toBe(5n);
  });
});

describe("CovenantSDK configuration", () => {
  it("exposes the configured addresses without handing out the internal object", () => {
    const { client } = fakePublicClient(() => 0n);
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });

    const addresses = sdk.getAddresses();
    expect(addresses.CovenantIdentity).toBe(BASE_SEPOLIA_ADDRESSES.CovenantIdentity);

    addresses.CovenantIdentity = ZERO;
    expect(sdk.getAddresses().CovenantIdentity).toBe(BASE_SEPOLIA_ADDRESSES.CovenantIdentity);
  });

  it("applies per-contract address overrides", async () => {
    const { client, readContract } = fakePublicClient(() => [ALICE, 1n, 1n, 0n, 0n, true, "0x"]);
    const sdk = new CovenantSDK({
      chainId: 84532,
      publicClient: client,
      contractAddresses: { CovenantIdentity: CAROL },
    });

    await sdk.getAgent(ALICE);
    expect(readContract.mock.calls[0][0].address).toBe(CAROL);
  });

  it("refuses a chain it has no addresses for", () => {
    const { client } = fakePublicClient(() => 0n);
    expect(() => new CovenantSDK({ chainId: 999999, publicClient: client })).toThrow(
      /Unsupported chain ID/,
    );
  });

  it("waits on a transaction receipt through the public client", async () => {
    const { client, waitForTransactionReceipt } = fakePublicClient(() => 0n);
    const sdk = new CovenantSDK({ chainId: 84532, publicClient: client });

    const receipt = await sdk.waitForTransaction("0xabc");
    expect(waitForTransactionReceipt).toHaveBeenCalledWith({ hash: "0xabc" });
    expect(receipt.blockNumber).toBe(42n);
  });
});
