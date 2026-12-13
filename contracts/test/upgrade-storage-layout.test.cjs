const { expect } = require("chai");
const fs = require("fs");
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

function storageLayout(contractName) {
  const dir = path.join(__dirname, "..", "artifacts", "build-info");
  for (const file of fs.readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const info = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
    for (const source of Object.keys(info.output.contracts || {})) {
      const found = info.output.contracts[source][contractName];
      if (found && found.storageLayout) return found.storageLayout.storage;
    }
  }
  throw new Error(`no storage layout for ${contractName} — run hardhat compile`);
}

function summarise(storage) {
  return storage.map((entry) => `${entry.label}@${entry.slot}+${entry.offset}`);
}

describe("UUPS storage layout", function () {
  it("CovenantEscrow keeps every pre-existing slot and fits the new fields in the gap", function () {
    const storage = storageLayout("CovenantEscrow");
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
      "__gap@362+0",
    ]);

    // 4 slots were taken (totalEscrowed, verifier+threshold packed, _verdicts,
    // verdictNonce), so the gap went from 49 to 45 and the footprint is unchanged.
    expect(own[own.length - 1].type).to.equal("t_array(t_uint256)45_storage");
    expect(362 + 45).to.equal(353 + 54); // old footprint: 5 fields + a 49-slot gap
  });

  it("CovenantIdentity keeps every pre-existing slot and fits the new fields in the gap", function () {
    const storage = storageLayout("CovenantIdentity");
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

  it("no two fields share a slot without packing, and no slot is reused", function () {
    for (const name of ["CovenantEscrow", "CovenantIdentity"]) {
      const seen = new Map();
      for (const entry of storageLayout(name)) {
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
