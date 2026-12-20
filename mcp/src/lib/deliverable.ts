/**
 * What a worker actually delivered, and the one hash that stands for it.
 *
 * The escrow stores a bytes32, and a bytes32 cannot be turned back into a repo.
 * Before this module the auto-verifier tried anyway: it treated the hash as a
 * URL, failed, and the live flow could never verify anything. The other way out
 * — trust a URL the worker hands the verifier at verification time — reopens the
 * hole where any good public repository gets scored and paid.
 *
 * So the deliverable is an attestation string, and the on-chain value is its
 * keccak256:
 *
 *   covenant://repo?url=https%3A%2F%2Fgithub.com%2Fowner%2Frepo&commit=<40-hex>
 *
 * The worker builds it once at submission, the escrow stores its hash, and the
 * verifier refuses to score or sign unless the attestation it can read hashes to
 * exactly the value on chain and the tree it checked out is that commit.
 */
import { keccak256, toBytes } from "viem";
import { loadStore, saveStore } from "./store.js";

export interface Deliverable {
  repoUrl: string;
  /** The commit that was delivered. Empty when the worker did not pin one. */
  commit: string;
}

export function encodeDeliverable(deliverable: Deliverable): string {
  return `covenant://repo?url=${encodeURIComponent(deliverable.repoUrl)}&commit=${encodeURIComponent(deliverable.commit)}`;
}

export function decodeDeliverable(attestation: string): Deliverable | null {
  if (!attestation.startsWith("covenant://repo?")) return null;
  const query = attestation.slice("covenant://repo?".length);
  const params = new URLSearchParams(query);
  const repoUrl = params.get("url") ?? "";
  const commit = params.get("commit") ?? "";
  if (!repoUrl) return null;
  return { repoUrl, commit };
}

/** The bytes32 the escrow stores for this attestation. */
export function deliverableHashOf(attestation: string): `0x${string}` {
  return keccak256(toBytes(attestation));
}

/** Attestations, keyed by task id, in the server's own store. */
export function recordDeliverable(taskId: number | bigint, attestation: string): void {
  const all = loadStore<Record<string, string>>("deliverables", {});
  all[String(taskId)] = attestation;
  saveStore("deliverables", all);
}

export function getDeliverable(taskId: number | bigint): string | null {
  const all = loadStore<Record<string, string>>("deliverables", {});
  return all[String(taskId)] ?? null;
}

/**
 * The deliverable a task is being paid for, resolved from its attestation and
 * proven against the value the escrow holds.
 *
 * This is the one place both signing paths resolve a task's target. The bot and
 * the auto-verifier used to resolve it separately, and the bot's path never
 * passed a commit at all: it cloned the default branch and signed a verdict for
 * whatever was there, so a worker could attest a reviewed commit, push another,
 * and be paid for the second. A missing attestation, a hash that does not match
 * the chain, a malformed record or a missing commit all fail closed.
 */
export function resolveAttestedDeliverable(taskId: number | bigint, onChainHash: string): Deliverable {
  const attestation = getDeliverable(taskId);
  if (!attestation) {
    throw new Error(
      `task ${taskId}: no submission attestation is on record, so the deliverable cannot be resolved; submit the repo URL and commit`
    );
  }
  const computed = deliverableHashOf(attestation);
  if (computed.toLowerCase() !== onChainHash.toLowerCase()) {
    throw new Error(`task ${taskId}: the recorded attestation hashes to ${computed}, not to the on-chain ${onChainHash}`);
  }
  const decoded = decodeDeliverable(attestation);
  if (!decoded) throw new Error(`task ${taskId}: the attestation is malformed`);
  if (!/^[0-9a-f]{40}$/i.test(decoded.commit)) {
    throw new Error(`task ${taskId}: the attestation carries no commit, so there is no tree to score`);
  }
  return decoded;
}
