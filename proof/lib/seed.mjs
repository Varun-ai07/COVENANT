/**
 * Small helpers for putting real state on the local chain, shared by the
 * sections that need something to read (MCP, CLI, Python SDK).
 */
import { ethers } from "ethers";
import { provider, wallet, artifact, addrs } from "./chain.mjs";

export function contracts() {
  const p = provider();
  const a = addrs();
  return {
    p,
    identity: new ethers.Contract(a.identity, artifact("CovenantIdentity"), p),
    escrow: new ethers.Contract(a.escrow, artifact("CovenantEscrow"), p),
    arbitration: new ethers.Contract(a.arbitration, artifact("CovenantArbitration"), p),
    settlement: new ethers.Contract(a.settlement, artifact("CovenantSettlement"), p),
  };
}

export async function chainId() {
  return Number((await provider().getNetwork()).chainId);
}

export async function latestTimestamp() {
  return Number((await provider().getBlock("latest")).timestamp);
}

/** MIN_DEADLINE is one hour, so aim well past it. */
export async function futureDeadline() {
  return (await latestTimestamp()) + 4200;
}

export async function register(signer, stakeEth = "0.01", metadata = "proof") {
  const { identity } = contracts();
  const stake = ethers.parseEther(stakeEth);
  const tx = await identity.connect(signer).register(stake, ethers.id(metadata), { value: stake });
  await tx.wait();
  return tx.hash;
}

export async function createTask({ client, worker, amountEth = "0.1", meta = "proof-task" }) {
  const { escrow } = contracts();
  const amount = ethers.parseEther(amountEth);
  const deadline = await futureDeadline();
  const tx = await escrow
    .connect(client)
    .createTask(worker.address, amount, deadline, ethers.id(meta), { value: amount });
  await tx.wait();
  const id = await escrow.taskCount();
  return { id, amount, deadline, hash: tx.hash };
}

export async function submit({ worker, taskId, deliverable = "https://github.com/Varun-ai07/COVENANT" }) {
  const { escrow } = contracts();
  const tx = await escrow.connect(worker).submitWork(taskId, ethers.id(deliverable));
  await tx.wait();
  return tx.hash;
}

/** The client's approval signature over (taskId, chainId, escrow). */
export async function clientApproval(client, taskId) {
  const { escrow } = contracts();
  const message = ethers.solidityPackedKeccak256(
    ["uint256", "uint256", "address"],
    [taskId, await chainId(), await escrow.getAddress()]
  );
  return client.signMessage(ethers.getBytes(message));
}

export async function complete({ client, taskId }) {
  const { escrow } = contracts();
  const sig = await clientApproval(client, taskId);
  const tx = await escrow.connect(client).completeTask(taskId, sig);
  await tx.wait();
  return tx.hash;
}

export async function taskRecord(taskId) {
  const { escrow } = contracts();
  const t = await escrow.getTask(taskId);
  return {
    client: t[0],
    worker: t[1],
    amount: t[2],
    deadline: Number(t[3]),
    status: Number(t[4]),
    disputeCount: Number(t[5]),
    metaHash: t[6],
  };
}

export const STATUS = [
  "None",
  "Created",
  "Funded",
  "Submitted",
  "Disputed",
  "Completed",
  "Failed",
  "Cancelled",
];

export function eth(v) {
  return `${ethers.formatEther(v)} ETH`;
}

export function wallets() {
  return { deployer: wallet(0), client: wallet(1), worker: wallet(2), fourth: wallet(3) };
}
