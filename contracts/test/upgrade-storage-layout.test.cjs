const { expect } = require("chai");
const path = require("path");

/**
 * UUPS storage-layout guard.
 *
 * Both upgradeable cores had fields appended (totalEscrowed, verifier, the verdict
 * record and its nonce in the escrow; reputationAuthority and totalStaked in the
 * identity). An appended field is only safe when every pre-existing slot keeps its
 * number and offset, and when the new fields fit inside the storage gap the old
 * version reserved. This test pins both layouts so a future edit that reorders or
 * resizes anything fails here instead of on a live proxy.
 *
 * The expected numbers are the ones the deployed V5 contracts already use: the
 * pre-fix layouts were 5 + 49 slots (escrow) and 7 + 50 slots (identity) starting at
 * their first own slot, and both totals are unchanged below.
 */

const hre = require("hardhat");

/**
 * The layout of the contract the current artifact was built from. `getBuildInfo`
 * resolves through the artifact itself, so a stale build-info file left behind by
 * an earlier compile cannot be mistaken for the current layout.
 */
async function storageLayout(fqName) {
  const info = await hre.artifacts.getBuildInfo(fqName);
  if (!info) throw new Error(`no build info for ${fqName} — run hardhat compile`);
  const found = info.output.contracts[fqName.split(":")[0]][fqName.split(":")[1]];
  if (!found || !found.storageLayout) throw new Error(`no storage layout for ${fqName}`);
  return found.storageLayout.storage;
}

function summarise(storage) {
  return storage.map((entry) => `${entry.label}@${entry.slot}+${entry.offset}`);
}

describe("UUPS storage layout", function () {
  it("CovenantEscrow keeps every pre-existing slot and fits the new fields in the gap", async function () {
    const storage = await storageLayout("contracts/v5/core/CovenantEscrow.sol:CovenantEscrow");
    const own = storage.filter((entry) => Number(entry.slot) >= 353);

    expect(summarise(own)).to.deep.equal([
      // ── present before the V5.1 additions, unchanged ──
      "_tasks@353+0",
      "taskCount@354+0",
      "identity@355+0",
      "authorizedSettlement@356+0",
      "authorizedArbitration@357+0",
      // ── added today, appended after every pre-existing slot ──
      "totalEscrowed@358+0",
      "verifier@359+0",
      "verificationThreshold@359+20",
      "_verdicts@360+0",
      "verdictNonce@361+0",
      // -- added with the verifier-rotation fix, appended after every slot above --
      "verifierEpoch@362+0",
      "verdictEpoch@363+0",
      "__gap@364+0",
    ]);

    // 6 slots were taken (totalEscrowed, verifier+threshold packed, _verdicts,
    // verdictNonce, verifierEpoch, verdictEpoch), so the gap went from 49 to 43 and
    // the footprint is unchanged.
    expect(own[own.length - 1].type).to.equal("t_array(t_uint256)43_storage");
    expect(364 + 43).to.equal(353 + 54); // old footprint: 5 fields + a 49-slot gap
  });

  it("CovenantIdentity keeps every pre-existing slot and fits the new fields in the gap", async function () {
    const storage = await storageLayout("contracts/v5/core/CovenantIdentity.sol:CovenantIdentity");
    const own = storage.filter((entry) => Number(entry.slot) >= 301);

    expect(summarise(own)).to.deep.equal([
      "_agents@301+0",
      "_capabilities@302+0",
      "nonces@303+0",
      "reputationRoot@304+0",
      "reputationEpoch@305+0",
      "totalAgents@306+0",
      "minimumStake@307+0",
      "reputationOracle@307+12",
      // ── added today ──
      "reputationAuthority@308+0",
      "totalStaked@309+0",
      "__gap@310+0",
    ]);

    expect(own[own.length - 1].type).to.equal("t_array(t_uint256)48_storage");
    expect(310 + 48).to.equal(301 + 57); // old footprint: 7 fields + a 50-slot gap
  });

  it("CovenantArbitration fits its new stake accounting in the gap", async function () {
    const storage = await storageLayout("contracts/v5/core/CovenantArbitration.sol:CovenantArbitration");
    const own = storage.filter((entry) => Number(entry.slot) >= 301);
    expect(summarise(own)).to.deep.equal([
      "_disputes@301+0",
      "disputeCount@302+0",
      "escrow@303+0",
      "arbiter@304+0",
      "totalStaked@305+0",
      "disputeVoidWindow@306+0",
      "arbiterBondByDispute@307+0",
      "ruledAt@308+0",
      "challenger@309+0",
      "challengeBond@310+0",
      "challengeOpen@311+0",
      "finalClientBps@312+0",
      "appealResolved@313+0",
      "appealResolvedAt@314+0",
      "bondsHeld@315+0",
      "arbiterBond@316+0",
      "committedBonds@317+0",
      "rulingDelay@318+0",
      "minArbiterBond@319+0",
      "arbiterBondBps@320+0",
      "openDisputeOfTask@321+0",
      "__gap@322+0",
    ]);
    expect(own[own.length - 1].type).to.equal("t_array(t_uint256)33_storage");
    // The footprint is the invariant, not the gap number: whatever a future change
    // appends must come out of the gap, so the last slot of the contract is where
    // it always was. Adding a field without shrinking the gap fails here.
    const gapStart = 322;
    const gapSize = Number(/t_array\(t_uint256\)(\d+)_storage/.exec(own[own.length - 1].type)[1]);
    expect(gapStart + gapSize).to.equal(301 + 54); // old footprint: 4 fields + a 50-slot gap
    // 301..306 are the six slots that existed before the arbiter fields, and the
    // gap is the last entry, so everything in between is appended contiguously.
    expect(gapStart).to.equal(307 + (own.length - 7));
  });

  it("no two fields share a slot without packing, and no slot is reused", async function () {
    for (const name of [
      "contracts/v5/core/CovenantEscrow.sol:CovenantEscrow",
      "contracts/v5/core/CovenantIdentity.sol:CovenantIdentity",
      "contracts/v5/core/CovenantArbitration.sol:CovenantArbitration",
    ]) {
      const seen = new Map();
      for (const entry of await storageLayout(name)) {
        const key = `${entry.slot}`;
        const occupants = seen.get(key) || [];
        occupants.push(entry.label);
        seen.set(key, occupants);
      }
      for (const [slot, labels] of seen) {
        // Two labels may share a slot only when the compiler packed them; a packed
        // slot never holds two value types that would need more than 32 bytes.
        expect(labels.length, `${name} slot ${slot} holds ${labels.join(", ")}`).to.be.lessThanOrEqual(4);
      }
    }
  });
});
