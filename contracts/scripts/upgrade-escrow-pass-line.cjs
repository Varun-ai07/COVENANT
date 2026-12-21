/**
 * The upgrade that carries the pass line, as ONE Safe transaction.
 *
 * migratePassLine has to run in the same transaction as the implementation swap.
 * If it is a separate proposal it becomes a third Safe nonce that nobody thinks to
 * make, and the proxy sits with the new code and the old bar - the exact state in
 * which hasPassingVerdict says a 75 passes while completeTask reverts.
 *
 * upgradeToAndCall(impl, migratePassLine()) is that one transaction: the proxy
 * upgrades and then delegatecalls the migration as itself, so msg.sender for the
 * onlyOwner check is the proxy's owner (the Safe), which is what signs.
 *
 * Usage:
 *   npx hardhat run scripts/upgrade-escrow-pass-line.cjs --network baseSepolia            # plan only
 *   npx hardhat run scripts/upgrade-escrow-pass-line.cjs --network baseSepolia -- --send  # deploy impl + Safe tx
 *
 * The plan mode prints the exact calldata, so the transaction can be checked before
 * anyone signs it.
 */
const hre = require("hardhat");
const { ethers, upgrades } = require("hardhat");

const ESCROW = process.env.COVENANT_ESCROW || "0x1764F36fe6b1181e168A8691E5fc2048Fa634B61";
const SEND = process.argv.includes("--send");

async function main() {
  const [signer] = await ethers.getSigners();
  const Art = await hre.artifacts.readArtifact("CovenantEscrow");
  const iface = new ethers.Interface(Art.abi);

  if (!Art.abi.some((f) => f.type === "function" && f.name === "migratePassLine")) {
    throw new Error("this tree's CovenantEscrow has no migratePassLine: the pass-line change is not in it");
  }

  const initData = iface.encodeFunctionData("migratePassLine", []);
  const current = new ethers.Contract(
    ESCROW,
    ["function verificationThreshold() view returns (uint8)", "function PASS_SCORE() view returns (uint8)", "function owner() view returns (address)"],
    ethers.provider
  );

  console.log(`PLAN\tescrow\t${ESCROW}`);
  console.log(`PLAN\tthreshold now\t${await current.verificationThreshold().catch(() => "unreadable (no PASS_SCORE yet)")}`);
  console.log(`PLAN\towner\t${await current.owner()}`);
  console.log(`PLAN\tinit data\t${initData}`);

  // Storage safety first: this refuses if the new implementation moves a slot.
  const Impl = await ethers.getContractFactory("CovenantEscrow");
  await upgrades.prepareUpgrade(ESCROW, Impl, { kind: "uups" });

  if (!SEND) {
    console.log("PLAN\tone Safe transaction\tupgradeToAndCall(<new impl>, " + initData + ")");
    console.log("PLAN\tno second proposal, no second nonce: the migration runs inside the upgrade");
    console.log("PLAN\tpreflight only: nothing deployed, nothing sent");
    return;
  }

  const impl = await upgrades.deployImplementation(Impl, { kind: "uups" });
  const implAddr = typeof impl === "string" ? impl : impl.address;
  console.log(`IMPL\t${implAddr}`);

  const data = iface.encodeFunctionData("upgradeToAndCall", [implAddr, initData]);
  console.log(`SAFE-CALL\tto ${ESCROW}\tvalue 0\tdata ${data}`);
  console.log("SAFE-CALL\tone proposal; after it executes, verificationThreshold must read PASS_SCORE");
  console.log(`SENDER\t${await signer.getAddress()}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
