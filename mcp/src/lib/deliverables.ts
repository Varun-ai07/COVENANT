/**
 * Where a submitted deliverable's URL lives.
 *
 * CovenantEscrow.submitWork stores one bytes32, so the chain keeps a hash of the
 * deliverable and not the deliverable's address. The auto-verifier needs the
 * address: it clones the repository to score it. It used to be handed the hash
 * and nothing else, so every submission made through corven_task ended in
 * "Cannot resolve repo URL from hash" and no task was ever scored.
 *
 * The submitting tool records the URL here, keyed by the exact bytes32 it put on
 * chain, and the verifier looks it up by that hash. The chain stays the record of
 * what was delivered (the hash); this index is how the verifier finds the bytes.
 *
 * Scope, stated plainly: the index is local to the server's data directory. A
 * verifier on another machine cannot see a URL recorded here, which is why an
 * IPFS CID is still the portable option.
 */
import { loadStore, saveStore } from "./store.js";

export interface DeliverableRecord {
  /** The URL or CID as the submitter gave it. */
  url: string;
  taskId: number;
  /** Address that submitted, so the verifier can check who said what. */
  worker: string;
  submittedAt: number;
}

type DeliverableIndex = Record<string, DeliverableRecord>;

const STORE = "deliverables";

function key(hash: string): string {
  return hash.trim().toLowerCase();
}

/** Record the URL a submission put on chain under `hash`. */
export function recordDeliverable(hash: string, record: DeliverableRecord): void {
  const index = loadStore<DeliverableIndex>(STORE, {});
  index[key(hash)] = record;
  saveStore(STORE, index);
}

/** The URL recorded for a bytes32 deliverable hash, if this server recorded one. */
export function lookupDeliverable(hash: string): DeliverableRecord | undefined {
  const index = loadStore<DeliverableIndex>(STORE, {});
  return index[key(hash)];
}
