/**
 * Whether the worker a verdict is about is a registered, staked agent.
 *
 * The escrow does not check this. A verdict signed for an unregistered worker
 * releases money to an address that never put up a stake, which is the sybil path
 * the stake exists to prevent — so the rule lives in the software that talks to
 * the escrow, not in the escrow. That is a gap in the contract, not a feature of
 * the tooling, and it is recorded in docs/verifier-contract-gaps.md.
 *
 * Both signing paths call this one function so they cannot drift: the auto-verifier
 * and the bot used to disagree, and the bot would sign for a worker the loop
 * refused.
 */
export const IDENTITY_REGISTRATION_ABI = [
  {
    name: "isRegistered",
    type: "function",
    stateMutability: "view",
    inputs: [{ name: "agent", type: "address" }],
    outputs: [{ name: "", type: "bool" }],
  },
] as const;

export interface RegistrationReader {
  readContract(args: {
    address: `0x${string}`;
    abi: typeof IDENTITY_REGISTRATION_ABI;
    functionName: "isRegistered";
    args: [`0x${string}`];
  }): Promise<unknown>;
}

/** Throws when the worker is not registered, with the reason a human can act on. */
export async function assertWorkerRegistered(
  client: RegistrationReader,
  identity: `0x${string}`,
  worker: `0x${string}`
): Promise<void> {
  const registered = (await client.readContract({
    address: identity,
    abi: IDENTITY_REGISTRATION_ABI,
    functionName: "isRegistered",
    args: [worker],
  })) as boolean;
  if (!registered) {
    throw new Error(
      `Worker ${worker} is not a registered agent in CovenantIdentity ${identity}. The escrow will pay it, but the stake that makes a worker accountable was never posted, so no verdict is signed for it.`
    );
  }
}
