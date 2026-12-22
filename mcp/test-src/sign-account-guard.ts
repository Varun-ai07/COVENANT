/**
 * Signing with an address instead of an account.
 *
 * viem reads a string account as "ask the node to sign", so it calls
 * personal_sign. The public Base Sepolia endpoints do not serve that method:
 * every release signed that way failed with MethodNotFound in production while
 * the same call passed on a local Hardhat node, which is how the bug shipped.
 * The guard makes the mistake fail wherever it is made, and the second check
 * here pins that local signing still works.
 */
import assert from "node:assert/strict";

// hardhat's first well-known key. The guard is about which account shape is
// passed, not about which key, and local signing never reaches the network.
process.env.PRIVATE_KEY = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
process.env.COVENANT_WALLET_MODE = "autonomous";
process.env.BASE_SEPOLIA_RPC_URL = "https://sepolia.base.org";

// Every check is a node:test subtest, so the runner emits one TAP line per check
// with the name it already had.
import { test as nodeTest } from "node:test";

const test = (name: string, fn: () => void | Promise<void>) => {
  nodeTest(name, async () => {
    await fn();
  });
};

test("signMessage refuses an address where an account belongs", async () => {
  const { getAccount, getWalletClient } = await import("../src/config.js");
  const wallet = getWalletClient();
  const account = getAccount();
  assert.ok(wallet && account, "a wallet built from PRIVATE_KEY");
  assert.throws(
    () => wallet.signMessage({ account: account.address, message: { raw: "0x1234" } }),
    /account object, not its address/,
    "a string account is refused before it reaches the node"
  );
});

test("signMessage with the account object signs locally", async () => {
  const { getAccount, getWalletClient } = await import("../src/config.js");
  const wallet = getWalletClient();
  const account = getAccount();
  const signature = await wallet.signMessage({ account, message: { raw: "0x1234" } });
  assert.match(signature, /^0x[0-9a-f]{130}$/i, "a 65-byte signature, produced without an RPC call");
});

test("the wallet client keeps the rest of its surface", async () => {
  const { getWalletClient } = await import("../src/config.js");
  const wallet = getWalletClient();
  assert.equal(typeof wallet.writeContract, "function", "writeContract is still there");
  assert.equal(typeof wallet.account?.address, "string", "the account is still attached");
});
