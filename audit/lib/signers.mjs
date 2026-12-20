/**
 * Signers for the standing harness.
 *
 * Local hardhat mode uses the documented development mnemonic. Any other network
 * uses keys from the environment, because those accounts have to be funded on a
 * real chain. Nothing here ever prints a key.
 */
import { ethers } from "ethers";

const MNEMONIC = "test test test test test test test test test test test junk";

export function isLocal() {
  return !process.env.COVENANT_NETWORK || process.env.COVENANT_NETWORK === "local";
}

export function provider() {
  return new ethers.JsonRpcProvider(
    process.env.PROOF_RPC_URL || "http://127.0.0.1:8545",
    undefined,
    { cacheTimeout: 0, batchMaxCount: 1 }
  );
}

const LOCAL_KEYS = [
  "COVENANT_DEPLOYER_KEY", "COVENANT_CLIENT_KEY", "COVENANT_WORKER_KEY",
  "COVENANT_FOURTH_KEY", "COVENANT_FIFTH_KEY", "COVENANT_SIXTH_KEY", "COVENANT_SEVENTH_KEY",
];

export function wallet(index) {
  if (isLocal()) {
    return ethers.HDNodeWallet.fromPhrase(MNEMONIC, undefined, `m/44'/60'/0'/0/${index}`).connect(provider());
  }
  const envName = LOCAL_KEYS[index];
  const key = envName ? process.env[envName] : undefined;
  if (!key) {
    throw new Error(
      `network is not local and ${envName} is unset: every role needs a funded key on a real chain`
    );
  }
  return new ethers.Wallet(key.startsWith("0x") ? key : `0x${key}`, provider());
}

export function wallets() {
  return { deployer: wallet(0), client: wallet(1), worker: wallet(2), fourth: wallet(3) };
}

/** The key whose signature releases escrow. Separate from the deployer on a real chain. */
export function verifierWallet() {
  if (isLocal()) return wallet(0);
  const key = process.env.COVENANT_VERIFIER_KEY;
  if (!key) throw new Error("COVENANT_VERIFIER_KEY is unset: the verdict has to be signed by escrow.verifier");
  return new ethers.Wallet(key.startsWith("0x") ? key : `0x${key}`, provider());
}

/**
 * The key that rules disputes. On a real chain it is its own key, never the
 * deployer: a deployer that can also rule every dispute can take any escrow
 * that reaches Disputed.
 */
export function arbiterWallet() {
  // Local deployments set the arbiter to the deployer: contracts/scripts/deploy-v5.cjs
  // initializes CovenantArbitration with [escrow, deployer.address], and that is the
  // script proof/lib/chain.mjs deploys with. Signing with any other local account
  // reverts NotArbiter. On a real chain the arbiter is its own key, which is what the
  // "not the deployer" check in audit/flow.mjs asserts.
  if (isLocal()) return wallet(0);
  const key = process.env.COVENANT_ARBITER_KEY;
  if (!key) throw new Error("COVENANT_ARBITER_KEY is unset: the ruling has to be signed by arbitration.arbiter");
  return new ethers.Wallet(key.startsWith("0x") ? key : `0x${key}`, provider());
}

/** Basescan link for a hash, when the chain is a Base network. */
export function explorerBase() {
  const id = Number(process.env.COVENANT_CHAIN_ID || 31337);
  if (id === 84532) return "https://sepolia.basescan.org";
  if (id === 8453) return "https://basescan.org";
  return null;
}
