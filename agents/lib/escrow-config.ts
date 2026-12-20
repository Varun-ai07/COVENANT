/**
 * Which escrow this verifier signs verdicts for.
 *
 * There is no default. The bot used to fall back to a hardcoded address, which
 * was the June deployment while the December one was live: a run with the
 * variable unset would have scored a real repository and signed a verdict for a
 * contract nobody was using, and looked green doing it. An unset or malformed
 * address now stops the run.
 */
export function resolveEscrowAddress(env: NodeJS.ProcessEnv = process.env): `0x${string}` {
  const raw = (env.COVENANT_ESCROW ?? "").trim();
  if (!raw) {
    throw new Error(
      "COVENANT_ESCROW is not set. The verifier has no default escrow: set it to the address in contracts/v5/deployed-addresses.baseSepolia.json."
    );
  }
  if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) {
    throw new Error(`COVENANT_ESCROW is not an address: ${raw}`);
  }
  return raw as `0x${string}`;
}
