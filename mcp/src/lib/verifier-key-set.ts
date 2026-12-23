/**
 * The addresses one verifier operator holds.
 *
 * The escrow refuses a verdict whose signer is the task's worker or the task's
 * client: `submitVerdict` reverts VerifierIsParty for either
 * (contracts/contracts/v5/core/CovenantEscrow.sol:661), and every money path
 * re-checks the recorded signer (`rejectByVerdict`:707, `hasPassingVerdict`:741,
 * `_requirePassingVerdict`:960). That closes one key judging its own work.
 *
 * It cannot close one operator holding two keys. A verifier key V signs, a worker
 * address W submits, and nothing on chain links them, so W submits the work and V
 * passes it while the escrow sees two unrelated addresses. Catching that needs an
 * address-to-operator binding the escrow does not have; docs/verifier-contract-
 * gaps.md section 2 records what each on-chain option would take.
 *
 * This module is the off-chain half: the verifier declines to sign a verdict for
 * a worker address it also holds. It is weaker than an on-chain binding by
 * construction. It holds only while this software is the thing signing, and only
 * for the addresses the operator declares here. A verifier that lies, or that
 * keeps an address off the list, is not caught by it, and nothing here can tell
 * whether the declared list is complete.
 */

export const VERIFIER_KEY_SET_ENV = "VERIFIER_KEY_SET";

/**
 * The declaration itself cannot be read.
 *
 * Distinct from a refusal on purpose: a refusal is a statement about one task
 * (its worker is an address the verifier holds), while this is a statement about
 * the service (it has no usable key set, so it must not sign anything until the
 * operator fixes it). Code that treats them the same tells every client its own
 * worker is the verifier's, which is false.
 */
export class VerifierKeySetUnreadable extends Error {
  constructor(message: string) {
    super(message);
    this.name = "VerifierKeySetUnreadable";
  }
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

/**
 * The operator's declared addresses, normalised to lowercase.
 *
 * Malformed input throws instead of being skipped. A key set this verifier cannot
 * read is a refusal to sign, not permission to sign for everything.
 */
export function parseVerifierKeySet(raw: string | undefined): string[] {
  const entries = (raw ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  const addresses = new Set<string>();
  for (const entry of entries) {
    if (!ADDRESS.test(entry)) {
      throw new VerifierKeySetUnreadable(
        `${VERIFIER_KEY_SET_ENV} holds something that is not an address: "${entry}". The verifier will not sign while its own key set is unreadable; fix the entry or remove it.`
      );
    }
    addresses.add(entry.toLowerCase());
  }
  return [...addresses];
}

/**
 * The full key set: what the operator declared, plus the address that is about to
 * sign. The signing key is in the set whether or not anyone listed it, so a
 * worker that is the verifier itself is refused even with nothing configured.
 */
export function verifierKeySet(
  signingAddress: string | undefined,
  raw: string | undefined = process.env[VERIFIER_KEY_SET_ENV]
): string[] {
  const addresses = new Set(parseVerifierKeySet(raw));
  if (signingAddress) addresses.add(signingAddress.toLowerCase());
  return [...addresses];
}

/**
 * The set as one line an operator can read at startup: how many addresses were
 * read, and which. Addresses only; a private key is never printed.
 */
export function describeVerifierKeySet(keySet: readonly string[]): string {
  const addresses = keySet.map((address) => address.toLowerCase());
  return `${addresses.length} address(es): ${addresses.length ? addresses.join(", ") : "(none)"}`;
}

/**
 * Whether a refusal recorded under `recorded` should be re-evaluated now that the
 * declaration reads `current`.
 *
 * Only a declaration that can be read, and differs from the one the refusal was
 * made under, re-opens the task. An unreadable set is not a fix: the operator has
 * broken something, and treating that as a change re-scores every refused task in
 * the store, a clone and a suite each, to reach the same refusal.
 */
export function declarationChanged(recorded: string | undefined, current: string | undefined): boolean {
  if (current === undefined) return false;
  return current !== recorded;
}

/** Throws when the task's worker is one of the verifier's own addresses. */
export function assertWorkerOutsideKeySet(worker: string, keySet: readonly string[]): void {
  const needle = worker.toLowerCase();
  if (!keySet.some((address) => address.toLowerCase() === needle)) return;
  throw new Error(
    `Worker ${worker} is one of this verifier's own addresses (${keySet.join(", ")}). A verdict from this key for that worker is the verifier passing its own work, so no verdict is signed. This is the off-chain half of the two-address gap: it holds only while this verifier runs this code, and only for the addresses in ${VERIFIER_KEY_SET_ENV}.`
  );
}
