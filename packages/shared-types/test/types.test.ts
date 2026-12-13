import { describe, it, expect } from "vitest";
import {
  BASE_MAINNET_ADDRESSES,
  BASE_SEPOLIA_ADDRESSES,
  CHAIN_CONFIGS,
  PRIORITY_LEVEL,
  RECEIPT_TYPE,
  TASK_STATUS,
  ZERO_ADDRESS,
} from "../src/index.js";

const ADDRESS_BOOKS = {
  baseSepolia: BASE_SEPOLIA_ADDRESSES,
  baseMainnet: BASE_MAINNET_ADDRESSES,
};

const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

describe("address books", () => {
  it("use one identical key set so a missing contract cannot slip through", () => {
    const sepoliaKeys = Object.keys(BASE_SEPOLIA_ADDRESSES).sort();
    const mainnetKeys = Object.keys(BASE_MAINNET_ADDRESSES).sort();
    expect(mainnetKeys).toEqual(sepoliaKeys);
    expect(sepoliaKeys.length).toBeGreaterThan(30);
  });

  it("hold valid 20-byte addresses everywhere", () => {
    for (const [bookName, book] of Object.entries(ADDRESS_BOOKS)) {
      for (const [name, address] of Object.entries(book)) {
        expect(address, `${bookName}.${name}`).toMatch(HEX_ADDRESS);
      }
    }
  });

  it("keep the V5 contracts the SDK and MCP call on Base Sepolia", () => {
    for (const name of [
      "CovenantIdentity",
      "CovenantEscrow",
      "CovenantSettlement",
      "CovenantArbitration",
      "CovenantAttestation",
      "CovenantGovernance",
      "InsurancePool",
    ] as const) {
      expect(BASE_SEPOLIA_ADDRESSES[name], name).toMatch(HEX_ADDRESS);
      expect(BASE_SEPOLIA_ADDRESSES[name], `${name} must not be the zero address`).not.toBe(ZERO_ADDRESS);
    }
  });

  it("mark Base mainnet as not deployed instead of shipping a placeholder as real", () => {
    for (const [name, address] of Object.entries(BASE_MAINNET_ADDRESSES)) {
      expect(address, `mainnet ${name}`).toBe(ZERO_ADDRESS);
    }
  });
});

describe("chain configs", () => {
  it("point each chain id at its own address book and explorer", () => {
    expect(CHAIN_CONFIGS[84532].addresses).toBe(BASE_SEPOLIA_ADDRESSES);
    expect(CHAIN_CONFIGS[84532].explorerUrl).toBe("https://sepolia.basescan.org");
    expect(CHAIN_CONFIGS[8453].addresses).toBe(BASE_MAINNET_ADDRESSES);
    expect(CHAIN_CONFIGS[8453].explorerUrl).toBe("https://basescan.org");
  });

  it("give every chain a name, an https RPC and an https explorer", () => {
    for (const [chainId, config] of Object.entries(CHAIN_CONFIGS)) {
      expect(config.name, `chain ${chainId}`).toBeTruthy();
      expect(config.rpcUrl).toMatch(/^https:\/\//);
      expect(config.explorerUrl).toMatch(/^https:\/\//);
    }
  });
});

describe("status maps", () => {
  it("cover every task status the escrow enum can produce", () => {
    expect(Object.keys(TASK_STATUS)).toHaveLength(8);
    expect(TASK_STATUS[0]).toBe("Created");
    expect(TASK_STATUS[4]).toBe("Completed");
    expect(TASK_STATUS[7]).toBe("Cancelled");
    // no gaps: a status index the map skips would print as undefined in the CLI
    for (let i = 0; i < 8; i++) {
      expect(TASK_STATUS[i as keyof typeof TASK_STATUS], `status ${i}`).toBeDefined();
    }
  });

  it("cover every ERC-8004 receipt type", () => {
    expect(Object.keys(RECEIPT_TYPE)).toHaveLength(6);
    expect(RECEIPT_TYPE[0]).toBe("TaskCompleted");
    expect(RECEIPT_TYPE[5]).toBe("ReputationUpdated");
  });

  it("cover every priority level", () => {
    expect(Object.keys(PRIORITY_LEVEL)).toHaveLength(4);
    expect(PRIORITY_LEVEL[3]).toBe("Urgent");
  });
});
