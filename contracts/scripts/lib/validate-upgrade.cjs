/**
 * Preflight an upgrade against a live proxy, and never let a skipped check look
 * like a passing one.
 *
 * The live proxies were deployed outside the OpenZeppelin plugin, so the manifest
 * holds no layout for the implementation they are running and validateUpgrade
 * fails with "Deployment at address 0x... is not registered". That failure is not a
 * layout failure, and reading it as "the guard refused" is the dangerous mistake:
 * the storage check never ran. This imports the proxy from chain and validates for
 * real, and if validation still fails it throws instead of continuing.
 *
 * forceImport writes the registration into .openzeppelin/<network>.json. That is
 * the point: the manifest should know the live proxy.
 */
const { ethers, upgrades } = require("hardhat");

async function assertUpgradeSafe(proxyAddress, contractName) {
  const Factory = await ethers.getContractFactory(contractName);
  const validate = () => upgrades.validateUpgrade(proxyAddress, Factory, { kind: "uups" });

  try {
    await validate();
    console.log(`PREFLIGHT\tvalidateUpgrade\tPASS\t${contractName} against ${proxyAddress}, no storage layout change`);
    return;
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (!/is not registered/i.test(msg)) {
      console.log(`PREFLIGHT\tvalidateUpgrade\tFAILED\t${msg.split("\n")[0]}`);
      throw e;
    }
    console.log(
      `PREFLIGHT\tvalidateUpgrade\tNOT RUN\t${contractName} at ${proxyAddress} is not registered in the manifest; importing from chain`
    );
  }

  await upgrades.forceImport(proxyAddress, Factory, { kind: "uups" });
  try {
    await validate();
    console.log(`PREFLIGHT\tvalidateUpgrade\tPASS after forceImport\t${contractName} against ${proxyAddress}, no storage layout change`);
  } catch (e) {
    console.log(`PREFLIGHT\tvalidateUpgrade\tFAILED\t${String((e && e.message) || e).split("\n")[0]}`);
    throw e;
  }
}

module.exports = { assertUpgradeSafe };
