/**
 * Move ownership of every COVENANT proxy from the deployer EOA to a 2-of-3 Safe,
 * on Base Sepolia, and prove it: the Safe acts first, the deployer is refused after.
 *
 * Keys are read from /tmp/keys and never printed.
 */
import { ethers } from "ethers";
import { readFileSync } from "node:fs";
import Safe from "@safe-global/protocol-kit";

const RPC = process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
const RECORD = JSON.parse(readFileSync(new URL("../contracts/v5/deployed-addresses.baseSepolia.json", import.meta.url), "utf8"));
const key = (n) => readFileSync(`/tmp/keys/${n}.key`, "utf8").trim();
const explorer = (h) => `https://sepolia.basescan.org/tx/${h}`;

const provider = new ethers.JsonRpcProvider(RPC);
const deployer = new ethers.Wallet(key("deployer"), provider);
const owners = ["s1", "s2", "s3"].map((n) => new ethers.Wallet(key(n), provider));

const OWNER_ABI = [
  "function owner() view returns (address)",
  "function transferOwnership(address)",
  "function pause()",
  "function unpause()",
  "function paused() view returns (bool)",
];
const ARB_ABI = ["function owner() view returns (address)", "function transferOwnership(address)", "function setArbiter(address)", "function arbiter() view returns (address)"];

const log = (...a) => console.log(...a);
const check = (ok, name, expected, actual) => log(`${ok ? "PASS" : "FAIL"}\t${name}\t${expected}\t${actual}`);

async function main() {
  log(`deployer ${deployer.address} balance ${ethers.formatEther(await provider.getBalance(deployer.address))} ETH`);
  log(`safe owners ${owners.map((o) => o.address).join(" ")}`);

  // 1. Deploy the Safe: 2-of-3, none of the keys is the deployer or the arbiter.
  let safeAddress = process.env.SAFE_ADDRESS || "";
  if (!safeAddress) {
    const predictedSafe = { safeAccountConfig: { owners: owners.map((o) => o.address), threshold: 2 } };
    const pending = await Safe.init({ provider: RPC, signer: deployer.privateKey, predictedSafe });
    safeAddress = await pending.getAddress();
    const deployTxData = await pending.createSafeDeploymentTransaction();
    const sent = await deployer.sendTransaction({ to: deployTxData.to, value: deployTxData.value, data: deployTxData.data });
    const deployReceipt = await sent.wait();
    log(`SAFE\t${safeAddress}\t${sent.hash}\t${explorer(sent.hash)}\tgas ${deployReceipt.gasUsed}`);
  } else {
    log(`SAFE\t${safeAddress}\talready deployed`);
  }
  const safe = await Safe.init({ provider: RPC, signer: deployer.privateKey, safeAddress });
  const onChainOwners = await safe.getOwners();
  const threshold = await safe.getThreshold();
  check(threshold === 2, "Safe threshold", "2", String(threshold));
  check(
    onChainOwners.length === 3 && !onChainOwners.includes(deployer.address) && !onChainOwners.includes(RECORD.authorities.arbiter),
    "Safe owners are the three fresh keys, not the deployer or the arbiter",
    owners.map((o) => o.address).join(","),
    onChainOwners.join(",")
  );

  // Gas money for the owner that submits the Safe transactions.
  const fund = await deployer.sendTransaction({ to: owners[0].address, value: ethers.parseEther("0.0004") });
  await fund.wait();

  const signAndExecute = async (transactions, label) => {
    const safe1 = await Safe.init({ provider: RPC, signer: owners[0].privateKey, safeAddress });
    let tx = await safe1.createTransaction({ transactions });
    tx = await safe1.signTransaction(tx);
    const safe2 = await Safe.init({ provider: RPC, signer: owners[1].privateKey, safeAddress });
    tx = await safe2.signTransaction(tx);
    const result = await safe1.executeTransaction(tx);
    const receipt = await result.transactionResponse.wait();
    log(`SAFE-TX\t${label}\t${receipt.hash}\t${explorer(receipt.hash)}\tgas ${receipt.gasUsed}\tstatus ${receipt.status}`);
    if (receipt.status !== 1 && receipt.status !== "success") throw new Error(`${label} reverted`);
    return receipt;
  };

  const escrow = new ethers.Contract(RECORD.contracts.CovenantEscrow, OWNER_ABI, deployer);

  // 2. Escrow first, then prove the Safe can act on it while the deployer still can.
  if ((await escrow.owner()) !== safeAddress) {
    const t1 = await escrow.transferOwnership(safeAddress);
    await t1.wait();
    log(`OWNER-TX\tCovenantEscrow -> Safe\t${t1.hash}\t${explorer(t1.hash)}`);
  }
  check((await escrow.owner()) === safeAddress, "escrow owner is the Safe", safeAddress, await escrow.owner());

  await signAndExecute(
    [
      { to: RECORD.contracts.CovenantEscrow, value: "0", data: escrow.interface.encodeFunctionData("pause") },
      { to: RECORD.contracts.CovenantEscrow, value: "0", data: escrow.interface.encodeFunctionData("unpause") },
    ],
    "escrow pause+unpause by the Safe"
  );
  check((await escrow.paused()) === false, "the Safe's owner-only call landed (paused then unpaused)", "paused false", String(await escrow.paused()));

  // 3. Every other proxy.
  const others = Object.entries(RECORD.contracts).filter(([n]) => n !== "CovenantEscrow");
  for (const [name, address] of others) {
    const abi = name === "CovenantArbitration" ? ARB_ABI : OWNER_ABI;
    const c = new ethers.Contract(address, abi, deployer);
    if ((await c.owner()) === safeAddress) { log(`OWNER-TX\t${name} -> Safe\talready the owner`); continue; }
    const tx = await c.transferOwnership(safeAddress);
    await tx.wait();
    log(`OWNER-TX\t${name} -> Safe\t${tx.hash}\t${explorer(tx.hash)}`);
  }

  // 4. The Safe exercises its authority on a second proxy, so this is not one lucky call.
  const arbitration = new ethers.Contract(RECORD.contracts.CovenantArbitration, ARB_ABI, deployer);
  const arbiter = await arbitration.arbiter();
  await signAndExecute(
    [{ to: RECORD.contracts.CovenantArbitration, value: "0", data: arbitration.interface.encodeFunctionData("setArbiter", [arbiter]) }],
    "arbitration.setArbiter by the Safe"
  );
  check((await arbitration.arbiter()) === arbiter, "arbiter unchanged after the Safe re-set it", arbiter, await arbitration.arbiter());

  // 5. The deployer can no longer do any of it.
  let pausedErr = "";
  try {
    const bad = await escrow.pause();
    await bad.wait();
  } catch (e) {
    pausedErr = (e.shortMessage || e.message || "").slice(0, 140);
  }
  check(pausedErr.length > 0, "the deployer can no longer pause escrow", "pause() reverts for the old owner", pausedErr || "it succeeded");

  let upgradeErr = "";
  try {
    const bad = await escrow.transferOwnership(deployer.address);
    await bad.wait();
  } catch (e) {
    upgradeErr = (e.shortMessage || e.message || "").slice(0, 140);
  }
  check(upgradeErr.length > 0, "the deployer can no longer take ownership back", "transferOwnership reverts", upgradeErr || "it succeeded");

  // 6. Read every owner back.
  const rows = [];
  for (const [name, address] of Object.entries(RECORD.contracts)) {
    const abi = name === "CovenantArbitration" ? ARB_ABI : OWNER_ABI;
    const owner = await new ethers.Contract(address, abi, provider).owner();
    rows.push([name, address, owner]);
    check(owner === safeAddress, `owner of ${name}`, safeAddress, owner);
  }
  log("OWNERS\t" + JSON.stringify(rows));
  log(`SAFE-ADDRESS\t${safeAddress}`);
}

main().catch((e) => {
  console.error("FAILED:", e.shortMessage || e.message || e);
  if (e.info) console.error(JSON.stringify(e.info).slice(0, 400));
  process.exitCode = 1;
});
