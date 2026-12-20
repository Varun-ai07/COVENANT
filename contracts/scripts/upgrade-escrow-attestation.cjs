/**
 * Put the attestation-submission code behind the live escrow proxy.
 *
 * WRITTEN, NOT RUN. Do not execute this until the authorship branch is merged and a
 * package carrying the new submitWork is published: the new code refuses every call to
 * `submitWork(uint256,bytes32)` with AttestationRequired, so upgrading the escrow while
 * old clients are still running breaks the verifier's live loop and the proof scripts
 * mid-flight. The upgrade and the publish are one step, in that order.
 *
 * The shape is the same as scripts/upgrade-arbiter-authority.cjs: the deployer deploys
 * the implementation (gas only, it cannot upgrade), then one Safe transaction carries
 * `upgradeToAndCall`. Two of the three signers sign it.
 *
 * Preflight, before anything is sent: upgrades.validateUpgrade against the live proxy
 * reads the layout recorded for the deployed implementation and refuses if the new one
 * moves, reorders or drops a slot. It also refuses to run against a tree whose escrow
 * does not have the attestation surface yet, which is the mistake this script exists to
 * make impossible.
 *
 * ONLY_PREFLIGHT=1 prints the layout and the guards and sends nothing.
 *
 * Keys are read from /tmp/keys and never printed.
 */
const { ethers, upgrades, artifacts, network } = require("hardhat");
const { readFileSync, existsSync } = require("node:fs");
const { assertUpgradeSafe } = require("./lib/validate-upgrade.cjs");

const RPC = process.env.BASE_SEPOLIA_RPC_URL || "https://sepolia.base.org";
const SAFE = "0xfC321C45B9705F87e4079C9F40c6D0122A2E20CF";
const ESCROW = "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
// What the live escrow must still report after the upgrade: these are the wiring values
// the deployment set, and an upgrade that resets any of them leaves a proxy that looks
// healthy and pays the wrong party.
const EXPECTED = {
  owner: SAFE,
  identity: "0xBFb501B93f20F5b397af0Ea3F2aBa397CD44Ecbf",
  authorizedSettlement: "0x2950207C766D32aA17dA32072E21b8Dbb7C7f7aD",
  authorizedArbitration: "0x3d32FaAC0Be5a06Bde864AC27980aBa2bFde9E0e",
  verifier: "0x7BCE5BaA1953295D207b26f4D78Bec7dc9B931E0",
};

const IMPL_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const key = (n) => {
  const p = `/tmp/keys/${n}.key`;
  if (!existsSync(p)) throw new Error(`missing ${p}: restore the deployer and two Safe signer keys from the vault first`);
  return readFileSync(p, "utf8").trim();
};
const explorer = (h) => `https://sepolia.basescan.org/tx/${h}`;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function main() {
  const onlyPreflight = process.env.ONLY_PREFLIGHT === "1";
  const provider = new ethers.JsonRpcProvider(RPC);

  // 1. Refuse to run from a tree that is not the attestation escrow. Without this the
  //    script would happily upgrade to a build that still takes a bare bytes32.
  const art = await artifacts.readArtifact("CovenantEscrow");
  const submit = art.abi.find((f) => f.type === "function" && f.name === "submitWork");
  const submitFns = art.abi.filter((f) => f.type === "function" && f.name === "submitWork");
  const takesAttestation = submitFns.some(
    (f) => f.inputs.length === 6 && f.inputs[1].type === "tuple"
  );
  if (!takesAttestation) {
    throw new Error(
      "this tree's CovenantEscrow has no submitWork(uint256,(...),string,string,bytes,bytes): " +
        "the attestation change is not in it, so there is nothing to upgrade to"
    );
  }
  const sigs = submitFns.map((f) => `${f.name}(${f.inputs.map((i) => i.type).join(",")})`).join(" + ");
  console.log(`GUARD\tsubmitWork overloads\t${submitFns.length}\t${sigs}`);
  console.log(`GUARD\tpackage version\t${require("../package.json").version}`);

  // 2. Storage safety against the deployed implementation. The live proxy is not in
  //    the manifest, so this imports it first rather than reporting a registration
  //    error that reads like a layout refusal while skipping the check entirely.
  await assertUpgradeSafe(ESCROW, "CovenantEscrow");

  if (onlyPreflight) {
    console.log("PREFLIGHT only: nothing deployed, nothing sent.");
    return;
  }

  // 3. Deploy the implementation. The proxy still points at the old one until the Safe
  //    transaction lands, so a failure here leaves the live escrow untouched.
  const deployer = new ethers.Wallet(key("deployer"), provider);
  const signers = ["s1", "s2"].map((n) => new ethers.Wallet(key(n), provider));
  const Impl = await ethers.getContractFactory("CovenantEscrow", deployer);
  const impl = await Impl.deploy();
  await impl.waitForDeployment();
  const implAddr = await impl.getAddress();
  const deployTx = impl.deploymentTransaction();
  console.log(`IMPL\t${implAddr}\t${deployTx.hash}\t${explorer(deployTx.hash)}`);

  // 4. One Safe transaction. upgradeToAndCall with empty data: the attestation code adds
  //    no state, so there is no initializer to run and no reinitializer to bump.
  const iface = new ethers.Interface(art.abi);
  const calls = [
    { to: ESCROW, value: "0", data: iface.encodeFunctionData("upgradeToAndCall", [implAddr, "0x"]) },
  ];
  const Safe = require("@safe-global/protocol-kit").default;
  const safe1 = await Safe.init({ provider: RPC, signer: signers[0].privateKey, safeAddress: SAFE });
  let tx = await safe1.createTransaction({ transactions: calls });
  tx = await safe1.signTransaction(tx);
  const safe2 = await Safe.init({ provider: RPC, signer: signers[1].privateKey, safeAddress: SAFE });
  tx = await safe2.signTransaction(tx);
  const result = await safe1.executeTransaction(tx);
  const receipt = await result.transactionResponse.wait();
  console.log(`SAFE-TX\tupgrade\t${receipt.hash}\t${explorer(receipt.hash)}\tgas ${receipt.gasUsed}\tstatus ${receipt.status}`);
  if (receipt.status !== 1 && receipt.status !== "success") throw new Error("the Safe transaction reverted");

  // 5. Read everything back. A green transaction is not the result; the proxy reporting
  //    the new code and the old wiring is.
  const escrow = new ethers.Contract(
    ESCROW,
    [
      "function owner() view returns (address)",
      "function identity() view returns (address)",
      "function authorizedSettlement() view returns (address)",
      "function authorizedArbitration() view returns (address)",
      "function verifier() view returns (address)",
      "function verificationThreshold() view returns (uint8)",
      "function totalEscrowed() view returns (uint256)",
      "function taskCount() view returns (uint256)",
      "function ATTESTATION_VERSION() view returns (uint8)",
      "function ATTESTATION_MAX_AGE() view returns (uint256)",
      "function ATTESTATION_FUTURE_SKEW() view returns (uint256)",
      "function SUBMISSION_TYPEHASH() view returns (bytes32)",
      "function eip712Domain() view returns (bytes1,string,string,uint256,address,bytes32,uint256[])",
      "function submitWork(uint256,bytes32) pure",
    ],
    provider
  );
  const liveImpl = ethers.getAddress("0x" + (await provider.getStorage(ESCROW, IMPL_SLOT)).slice(26));
  console.log(`READ\timplementation\t${liveImpl}\tmatch ${same(liveImpl, implAddr)}`);
  if (!same(liveImpl, implAddr)) throw new Error("the proxy did not move to the new implementation");

  const checks = [
    ["owner", await escrow.owner(), EXPECTED.owner],
    ["identity", await escrow.identity(), EXPECTED.identity],
    ["authorizedSettlement", await escrow.authorizedSettlement(), EXPECTED.authorizedSettlement],
    ["authorizedArbitration", await escrow.authorizedArbitration(), EXPECTED.authorizedArbitration],
    ["verifier", await escrow.verifier(), EXPECTED.verifier],
  ];
  for (const [label, actual, want] of checks) {
    const ok = same(actual, want);
    console.log(`READ\t${label}\t${actual}\t${ok ? "unchanged" : `CHANGED, expected ${want}`}`);
    if (!ok) throw new Error(`${label} changed during the upgrade`);
  }

  const [fields, name, version, chainId, verifyingContract] = await escrow.eip712Domain();
  console.log(`READ\teip712Domain\t${name} v${version} chainId ${chainId} verifying ${verifyingContract}\tfields ${fields}`);
  console.log(`READ\tverificationThreshold\t${await escrow.verificationThreshold()}`);
  console.log(`READ\ttotalEscrowed\t${ethers.formatEther(await escrow.totalEscrowed())} ETH`);
  console.log(`READ\ttaskCount\t${await escrow.taskCount()}`);
  console.log(`READ\tATTESTATION_VERSION\t${await escrow.ATTESTATION_VERSION()}`);
  console.log(`READ\tATTESTATION_MAX_AGE\t${await escrow.ATTESTATION_MAX_AGE()}`);
  console.log(`READ\tATTESTATION_FUTURE_SKEW\t${await escrow.ATTESTATION_FUTURE_SKEW()}`);
  console.log(`READ\tSUBMISSION_TYPEHASH\t${await escrow.SUBMISSION_TYPEHASH()}`);

  // The old call must now refuse by name rather than fall through. This is a call, not a
  // transaction: it reverts either way, and the point is which error comes back.
  try {
    await escrow["submitWork(uint256,bytes32)"].staticCall(1, ethers.ZeroHash);
    console.log("READ\told submitWork(uint256,bytes32)\tDID NOT REVERT\tthat is a broken upgrade");
    throw new Error("the old submitWork still succeeds");
  } catch (e) {
    const named = (e.data || e.info?.error?.data || "").slice(0, 10);
    const selector = ethers.id("AttestationRequired()").slice(0, 10);
    console.log(`READ\told submitWork(uint256,bytes32)\treverts ${named}\tAttestationRequired ${selector}\t${named === selector ? "named as designed" : "different error, check it"}`);
  }
}

main().catch((e) => {
  console.error("FAILED:", e.shortMessage || e.message || e);
  process.exitCode = 1;
});
