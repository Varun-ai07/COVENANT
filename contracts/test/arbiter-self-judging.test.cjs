const { expect } = require("chai");
const { ethers, upgrades, network } = require("hardhat");
const { attestationArgs } = require("./helpers/attestation.cjs");

/**
 * An arbiter that is a party to the disputed task is judging its own dispute.
 *
 * submitRuling checked msg.sender == arbiter, the arbiter's EIP-712 signature and
 * the bond behind the ruling, but never whether the arbiter is the client or the
 * worker of the task it is about to rule on. The escrow refuses a settlement whose
 * caller is a party (settleDisputedTask), but it sees the arbitration contract as
 * the caller and never the arbiter behind it, so that guard could not close this.
 *
 * The refusal is on the recovered signer rather than on msg.sender, so it holds even
 * if the ruling is relayed through another address later.
 */
describe("Arbitration — an arbiter cannot rule its own dispute", function () {
  const HOUR = 60 * 60;
  const AMOUNT = ethers.parseEther("1");
  const STAKE = ethers.parseEther("0.001");
  const BOND = ethers.parseEther("1");

  let owner, client, worker, arbiter, stranger;

  before(async function () {
    [owner, client, worker, arbiter, stranger] = await ethers.getSigners();
  });

  /** Deploy the pair with `arbiterSigner` as the arbiter, bonded. */
  async function deployPair(arbiterSigner) {
    const Identity = await ethers.getContractFactory("CovenantIdentity");
    const identity = await upgrades.deployProxy(Identity, [ethers.parseEther("0.001"), owner.address], { kind: "uups" });

    const Escrow = await ethers.getContractFactory("CovenantEscrow");
    const escrow = await upgrades.deployProxy(Escrow, [await identity.getAddress()], { kind: "uups" });

    const Arbitration = await ethers.getContractFactory("CovenantArbitration");
    const arbitration = await upgrades.deployProxy(
      Arbitration,
      [await escrow.getAddress(), arbiterSigner.address],
      { kind: "uups" }
    );

    await escrow.setAuthorizedArbitration(await arbitration.getAddress());
    await identity.setReputationAuthority(await escrow.getAddress());
    await arbitration.connect(arbiterSigner).postArbiterBond({ value: BOND });

    return { identity, escrow, arbitration };
  }

  async function disputedTask(escrow, arbitration) {
    const now = (await ethers.provider.getBlock("latest")).timestamp;
    await escrow
      .connect(client)
      .createTask(worker.address, AMOUNT, now + 2 * HOUR + 120, ethers.ZeroHash, { value: AMOUNT });
    await escrow.connect(worker).submitWork(1, ...(await attestationArgs(escrow, worker, 1)));
    await escrow.connect(client).disputeTask(1);
    await arbitration.connect(client).createDispute(1, ethers.ZeroHash);
    await arbitration.connect(client).stakeForDispute(1, { value: STAKE });
    await arbitration.connect(worker).stakeForDispute(1, { value: STAKE });
    return 1n;
  }

  async function rulingSignature(arbitration, signer, disputeId, ruling, splitBps) {
    const { chainId } = await ethers.provider.getNetwork();
    const hash = ethers.solidityPackedKeccak256(
      ["uint256", "uint8", "uint16", "uint256", "address"],
      [disputeId, ruling, splitBps, chainId, await arbitration.getAddress()]
    );
    return signer.signMessage(ethers.getBytes(hash));
  }

  it("refuses a ruling signed by an arbiter who is the task's client", async function () {
    const { escrow, arbitration } = await deployPair(client);
    const disputeId = await disputedTask(escrow, arbitration);

    // The client is the arbiter: it disputed the task and would rule itself paid.
    const sig = await rulingSignature(arbitration, client, disputeId, 1, 0);
    await expect(
      arbitration.connect(client).submitRuling(disputeId, 1, 0, sig)
    ).to.be.revertedWithCustomError(arbitration, "ArbiterIsParty");

    // No ruling was recorded, so there is nothing to settle.
    expect((await arbitration.getDispute(disputeId)).ruling).to.equal(0n);
    await expect(arbitration.connect(stranger).settleDispute(disputeId)).to.be.revertedWithCustomError(
      arbitration,
      "NotRuled"
    );
  });

  it("refuses a ruling signed by an arbiter who is the task's worker", async function () {
    const { escrow, arbitration } = await deployPair(worker);
    const disputeId = await disputedTask(escrow, arbitration);

    const sig = await rulingSignature(arbitration, worker, disputeId, 2, 0);
    await expect(
      arbitration.connect(worker).submitRuling(disputeId, 2, 0, sig)
    ).to.be.revertedWithCustomError(arbitration, "ArbiterIsParty");

    expect((await arbitration.getDispute(disputeId)).ruling).to.equal(0n);
  });

  it("still lets an arbiter who is neither party rule and settle", async function () {
    const { escrow, arbitration } = await deployPair(arbiter);
    const disputeId = await disputedTask(escrow, arbitration);

    const sig = await rulingSignature(arbitration, arbiter, disputeId, 1, 0);
    // submitRuling is arbiter-only here (msg.sender must be the arbiter), so the
    // ruling comes from the arbiter itself; the refusal above is about the signature.
    await expect(arbitration.connect(arbiter).submitRuling(disputeId, 1, 0, sig)).to.emit(
      arbitration,
      "DisputeRuled"
    );
    expect((await arbitration.getDispute(disputeId)).ruling).to.equal(1n);

    const clientBefore = await ethers.provider.getBalance(client.address);
    await network.provider.send("evm_increaseTime", [3 * 24 * 60 * 60]);
    await network.provider.send("evm_mine", []);
    await arbitration.connect(stranger).settleDispute(disputeId);

    // Client wins: the escrow amount once, plus its own stake and the slashed half
    // of the worker's. The task closes as Settled and the escrow is empty.
    expect((await ethers.provider.getBalance(client.address)) - clientBefore).to.equal(AMOUNT + STAKE + STAKE / 2n);
    expect((await escrow.getTask(1)).status).to.equal(8n);
    expect(await escrow.totalEscrowed()).to.equal(0n);
  });
});
