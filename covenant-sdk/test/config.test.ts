import { describe, it, expect } from "vitest";
import {
  CHAIN_CONFIGS,
  DEFAULT_ADDRESSES,
  V2_ADDRESSES,
  getContractAddresses,
  getV2ContractAddresses,
  isDeployed,
} from "../src/config.js";
import { BASE_SEPOLIA_ADDRESSES, ZERO_ADDRESS } from "@covenant/shared-types";

const ZERO = "0x0000000000000000000000000000000000000000";

describe("contract address book", () => {
  it("ships Base Sepolia addresses for every contract the SDK calls", () => {
    for (const [name, address] of Object.entries(BASE_SEPOLIA_ADDRESSES)) {
      expect(address, `${name} must be a 20-byte hex address`).toMatch(/^0x[0-9a-fA-F]{40}$/);
    }
    // the SDK's default chain must not be empty for the contracts it uses
    expect(BASE_SEPOLIA_ADDRESSES.CovenantIdentity).not.toBe(ZERO);
    expect(BASE_SEPOLIA_ADDRESSES.CovenantEscrow).not.toBe(ZERO);
  });

  it("merges overrides over the defaults", () => {
    const override = "0x4444444444444444444444444444444444444444";
    const merged = getContractAddresses(84532, { CovenantIdentity: override });
    expect(merged.CovenantIdentity).toBe(override);
    expect(merged.CovenantEscrow).toBe(BASE_SEPOLIA_ADDRESSES.CovenantEscrow);
    // the defaults themselves are untouched
    expect(DEFAULT_ADDRESSES[84532].CovenantIdentity).toBe(BASE_SEPOLIA_ADDRESSES.CovenantIdentity);
  });

  it("names the supported chains when asked for an unknown one", () => {
    expect(() => getContractAddresses(1)).toThrow(/Unsupported chain ID: 1/);
    expect(() => getV2ContractAddresses(1)).toThrow(/Unsupported chain ID for V2: 1/);
  });

  it("reports deployment only for chains with real addresses", () => {
    expect(isDeployed(84532)).toBe(true);
    expect(isDeployed(8453)).toBe(false);
    expect(isDeployed(1)).toBe(false);
  });

  it("keeps V2 addresses separate from V5 addresses", () => {
    const v2 = getV2ContractAddresses(84532);
    expect(v2.TaskEscrow).not.toBe(BASE_SEPOLIA_ADDRESSES.TaskEscrow);
    expect(V2_ADDRESSES[84532].DisputeResolution).toMatch(/^0x[0-9a-fA-F]{40}$/);
  });

  it("has a chain definition for every address book", () => {
    for (const chainId of Object.keys(DEFAULT_ADDRESSES)) {
      const config = CHAIN_CONFIGS[Number(chainId) as keyof typeof CHAIN_CONFIGS];
      expect(config, `chain ${chainId}`).toBeDefined();
      expect(config.chain.id).toBe(Number(chainId));
    }
  });

  it("marks Base mainnet as undeployed rather than shipping placeholders as real", () => {
    const mainnet = DEFAULT_ADDRESSES[8453];
    for (const [name, address] of Object.entries(mainnet)) {
      expect(address, `${name} on mainnet`).toBe(ZERO_ADDRESS);
    }
  });
});
