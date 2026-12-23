import { formatEther, parseEther } from "viem";
import { ClientInputError, describeClientError } from "./clientErrors.js";
import { unknownStateRefusal } from "./taskState.js";

// ─── Response Types ───────────────────────────────────────────

export interface SuccessResponse {
  success: true;
  summary: string;
  data: Record<string, unknown>;
  txHash?: string;
  basescanUrl?: string;
  nextSteps?: string[];
  workflowState?: Record<string, unknown>;
}

export interface ErrorResponse {
  success: false;
  error: string;
  cause: string;
  fix: string;
  retryable: boolean;
}

// ─── Success Formatter ────────────────────────────────────────

export function formatSuccess(
  summary: string,
  data: Record<string, unknown>,
  txHash?: string,
  nextSteps?: string[],
  workflowState?: Record<string, unknown>
): { content: Array<{ type: "text"; text: string }> } {
  const response: SuccessResponse = {
    success: true,
    summary,
    data,
    ...(txHash && {
      txHash,
      basescanUrl: `https://sepolia.basescan.org/tx/${txHash}`,
    }),
    ...(nextSteps && { nextSteps }),
    ...(workflowState && { workflowState }),
  };
  return {
    content: [{ type: "text", text: JSON.stringify(response, null, 2) }],
  };
}

// ─── Error Formatter ──────────────────────────────────────────

export function formatStructuredError(
  error: string,
  cause: string,
  fix: string,
  retryable = true
): { isError: true; content: Array<{ type: "text"; text: string }> } {
  return {
    // A failure the host can see as a failure. With isError:false the calling
    // model was told the call succeeded and reported the error text as data.
    isError: true,
    content: [{ type: "text", text: `${error}\n\nWhat happened: ${cause}\n\nNext step: ${fix}` }],
  };
}

// ─── Contract Error Parser ────────────────────────────────────

export function parseContractError(err: unknown): ErrorResponse {
  // A request the tool itself refused already carries its explanation.
  if (err instanceof ClientInputError) return { success: false, ...err.clientError };
  const msg = String(err);

  if (msg.includes("InsufficientStake")) {
    return { success: false, error: "Registration failed: wallet does not have enough ETH for the stake deposit.", cause: "The wallet needs at least 0.001 ETH for the stake plus ~0.0002 ETH for gas.", fix: "Get free testnet ETH at https://app.optimism.io/faucet (select Base Sepolia). Then retry corven_agent({ action: 'register' }).", retryable: true };
  }
  if (msg.includes("AlreadyRegistered")) {
    return { success: false, error: "This wallet address is already registered as an agent.", cause: "corven_agent({ action: 'register' }) can only be called once per wallet address.", fix: "Use corven_agent({ action: 'get', address: '<wallet>' }) to see the existing profile.", retryable: false };
  }
  if (msg.includes("AgentNotActive") || msg.includes("NotRegistered")) {
    return { success: false, error: "The specified agent address is not registered or has been deactivated.", cause: "Either the wallet has never called corven_agent({ action: 'register' }), or the agent was deactivated.", fix: "Call corven_agent({ action: 'get', address }) to check status. If not registered, call corven_agent({ action: 'register' }) first.", retryable: false };
  }
  if (msg.includes("InvalidStatus")) {
    return { success: false, error: "This operation cannot be performed on a task in its current status.", cause: "Each task function is only valid at specific lifecycle states.", fix: "Call corven_task({ action: 'get', taskId }) to see the current status. Funded -> corven_task({ action: 'submit' }). Submitted -> corven_task({ action: 'verify' }) or corven_task({ action: 'dispute' }).", retryable: false };
  }
  if (msg.includes("DeadlinePassed")) {
    return { success: false, error: "The task deadline has already passed.", cause: "The Unix timestamp deadline set when the task was created has elapsed.", fix: "A task past its deadline keeps the status it had: a Funded task is still Funded, and the client reclaims it with corven_task({ action: 'refund' }); a Submitted task still holds its submission. Read it with corven_task({ action: 'get', taskId }) before choosing, and if the worker submitted in time use corven_task({ action: 'claim' }) or corven_task({ action: 'verify' }).", retryable: false };
  }
  if (msg.includes("NotAuthorized") || msg.includes("OwnableUnauthorizedAccount") || msg.includes("Unauthorized")) {
    return { success: false, error: "Your wallet does not have permission to call this function.", cause: "Only the designated client, worker, or contract owner can call this function.", fix: "Ensure PRIVATE_KEY in your environment matches the client or worker address for this task.", retryable: false };
  }
  if (msg.includes("NoPassingVerdict")) {
    return { success: false, error: "The escrow will not release this task: it has no passing verifier verdict.", cause: "CovenantEscrow gates release on a verifier-signed verdict whose score clears the threshold. Without one, completeTask, claimVerifiedTask and batchSettle all revert NoPassingVerdict.", fix: "Read the verdict with corven_task({ action: 'verdict' }). If there is none, the verifier must sign one and it must be relayed with corven_task({ action: 'submit_verdict' }). If the score is below the threshold, ask for a revision or dispute the task.", retryable: false };
  }
  if (msg.includes("VerdictNonceUsed")) {
    return { success: false, error: "That verdict nonce has already been used for this task.", cause: "The escrow requires each new verdict for a task to carry a strictly higher nonce than the stored one, so an old verdict cannot be replayed.", fix: "Read the stored nonce with corven_task({ action: 'verdict' }) and have the verifier sign with a higher one.", retryable: false };
  }
  if (msg.includes("VerdictNotFresh")) {
    return { success: false, error: "The verdict timestamp is too old or too far in the future.", cause: "The escrow rejects a verdict whose issuedAt is older than its maximum age, or further in the future than its allowed skew.", fix: "Re-issue the verdict with a current issuedAt and a new nonce, then relay it again.", retryable: true };
  }
  if (msg.includes("InvalidVerdictSignature")) {
    return { success: false, error: "The verdict was not signed by the escrow's verifier address.", cause: "The escrow recovers the signer from the signature over (taskId, worker, deliverableHash, score, nonce, issuedAt). A different key, a different chain, or a different deliverableHash each recover a different address. The deliverableHash is the one the task holds now, and submitWork replaces it with the hash of the submission attestation - so a verdict signed over the description hash the task carried before submission fails exactly this way, looking like the wrong key.", fix: "Read the task after the work was submitted (corven_task({ action: 'get', taskId })) and sign the verdict over the metaHash it reports now, not the one from before submission. Then check that the signing wallet is the address the escrow lists as verifier.", retryable: false };
  }
  if (msg.includes("DeadlineNotPassed")) {
    return { success: false, error: "The task deadline has not passed yet.", cause: "claimVerifiedTask and refundExpiredTask are only allowed strictly after the deadline; the client's own release works at any time.", fix: "Wait for the deadline, or use corven_task({ action: 'verify' }) as the client to release now.", retryable: true };
  }
  if (msg.includes("NotDisputed")) {
    return { success: false, error: "This task is not in Disputed status.", cause: "settleDisputedTask only closes a task that is currently Disputed.", fix: "Check the status with corven_task({ action: 'get' }). File the dispute first with corven_task({ action: 'dispute' }).", retryable: false };
  }
  if (msg.includes("InvalidBps")) {
    return { success: false, error: "The basis-point split is out of range.", cause: "clientBps must be between 0 and 10000 inclusive.", fix: "Pass clientBps between 0 (worker gets everything) and 10000 (client gets everything).", retryable: false };
  }
  if (msg.includes("VoidWindowNotPassed")) {
    return { success: false, error: "The dispute cannot be voided by a non-arbiter yet.", cause: "Only the arbiter or the owner may void a dispute before the void window has elapsed since it was created. Until then the stakes stay held.", fix: "Read the window with corven_arbitration({ action: 'void_window' }) and retry after it has passed, or have the arbiter rule and settle.", retryable: true };
  }
  if (msg.includes("NotActionable")) {
    return { success: false, error: "The task is not in a state this action can act on.", cause: "refundExpiredTask needs a Funded task, and the other lifecycle calls each need their own status.", fix: "Read the status with corven_task({ action: 'get' }) and pick the action that matches it.", retryable: false };
  }
  if (msg.includes("NotWorker")) {
    return { success: false, error: "Only the task's worker can do this.", cause: "claimVerifiedTask and submitWork are restricted to the address recorded as the task's worker.", fix: "Connect the worker wallet, or use the client-side release with corven_task({ action: 'verify' }).", retryable: false };
  }
  if (msg.includes("NotClient")) {
    return { success: false, error: "Only the task's client can do this.", cause: "refundExpiredTask and completeTask are restricted to the address recorded as the task's client.", fix: "Connect the client wallet for this task.", retryable: false };
  }
  // The escrow raises this for every status other than Submitted, so "there is no
  // submission yet" is wrong for all of them but one: a completed task has a
  // submission and has been paid for, and telling its worker to submit again sent
  // a live run after work that already existed. Where the status is known the
  // tool refuses before the call (lib/taskState.ts); this is the fallback for the
  // revert itself, and it sends the caller to read the state rather than telling
  // anyone to submit.
  if (msg.includes("NotSubmitted")) {
    return { success: false, ...unknownStateRefusal() };
  }
  if (msg.includes("NotFunded")) {
    return { success: false, error: "The task has no escrow balance.", cause: "The action needs a funded task.", fix: "Fund it with corven_task({ action: 'fund' }) or create it with the payment attached.", retryable: false };
  }
  if (msg.includes("NotReputationAuthority")) {
    return { success: false, error: "Reputation can only be written by the escrow the identity authorizes.", cause: "CovenantIdentity.applyReputationDelta is restricted to the reputation authority contract, not to agents.", fix: "Reputation moves as a side effect of completing, failing or disputing tasks. There is no agent-facing write.", retryable: false };
  }
  if (msg.includes("StakeBelowMinimum") || msg.includes("InsufficientStake")) {
    return { success: false, error: "The stake would fall below the contract minimum, or the record does not hold that much.", cause: "CovenantIdentity refuses a withdrawal that leaves less than minimumStake, and refuses a stake below it.", fix: "Withdraw a smaller amount, or add stake first with corven_agent({ action: 'stake' }).", retryable: false };
  }
  if (msg.includes("CapabilityExpired")) {
    return { success: false, error: "The capability expiry is in the past.", cause: "grantCapability requires an expiry strictly after the current block time.", fix: "Pass a future unix timestamp for expiry.", retryable: false };
  }
  if (msg.includes("ExcessiveWithdraw")) {
    return { success: false, error: "That withdrawal exceeds what the contract may release.", cause: "Emergency withdrawal is capped at the balance that is not owed to a task or a stake, and at 10% of the balance per call.", fix: "This is an owner-only recovery path for surplus. It cannot be used to take escrowed money.", retryable: false };
  }
  if (msg.includes("insufficient funds") || msg.includes("InsufficientFunds")) {
    return { success: false, error: "Wallet does not have enough ETH to cover this transaction.", cause: "The total cost (payment amount + gas fee) exceeds the wallet balance.", fix: "Get free testnet ETH at https://app.optimism.io/faucet (select Base Sepolia). You need the payment amount plus approximately 0.0005 ETH for gas.", retryable: true };
  }
  if (msg.includes("SelfHire")) {
    return { success: false, error: "You cannot hire yourself as the worker for your own task.", cause: "The client and worker wallet addresses must be different.", fix: "Ask the client for a different worker address. Discovery is local, so list what this client has seen with corven_agent({ action: 'find', capability }).", retryable: false };
  }
  if (msg.includes("TaskNotFound") || msg.includes("task not found")) {
    return { success: false, error: "No task found with that ID.", cause: "The taskId does not exist on this contract.", fix: "Read one id with corven_task({ action: 'get', taskId }), or list the ids assigned to a worker with corven_task({ action: 'list', worker: '<address>' }).", retryable: false };
  }
  if (msg.includes("BidAlreadySubmitted")) {
    return { success: false, error: "You have already submitted a bid on this task.", cause: "Only one bid per worker per open task is allowed.", fix: "V5 assigns tasks directly at creation and has no bidding, so there is no bid to withdraw or replace: assign the worker with corven_task({ action: 'create', worker: '<address>' }).", retryable: false };
  }
  // Arbitration: a ruling is a proposal, not a payout, and the bond is what
  // makes it cost something. Each of these is a state a user reaches routinely
  // rather than a failure to debug.
  if (msg.includes("RulingDelayNotPassed")) {
    return { success: false, error: "The ruling is recorded, but its waiting period has not passed yet.", cause: "CovenantArbitration.settleDispute reverts RulingDelayNotPassed until the ruling delay has elapsed since the ruling (or since the appeal was resolved), three days by default. The delay is the window in which either party may challenge.", fix: "Wait out the delay, or read it and the timestamps with corven_arbitration({ action: 'get' }). If the ruling is wrong, challenge it before the window closes rather than waiting to settle.", retryable: true };
  }
  if (msg.includes("ChallengePending")) {
    return { success: false, error: "A challenge is open on this dispute, so the ruling cannot be settled.", cause: "CovenantArbitration.settleDispute reverts ChallengePending while challengeOpen is true. Only the appeal court can move it now.", fix: "The contract owner resolves it with corven_arbitration({ action: 'resolve_appeal' }) and a final split. Settlement waits out the ruling delay again from that resolution.", retryable: true };
  }
  if (msg.includes("ChallengeWindowClosed")) {
    return { success: false, error: "The window to challenge this ruling has closed.", cause: "challengeRuling only accepts a challenge before ruledAt plus the ruling delay.", fix: "The ruling stands; settle it with corven_arbitration({ action: 'settle' }) once the delay has passed.", retryable: false };
  }
  if (msg.includes("ChallengeAlreadyOpen")) {
    return { success: false, error: "This ruling has already been challenged.", cause: "challengeRuling reverts ChallengeAlreadyOpen once a challenge is open for the dispute; one challenge per ruling.", fix: "Wait for the owner to resolve the appeal with corven_arbitration({ action: 'resolve_appeal' }).", retryable: false };
  }
  if (msg.includes("NoChallenge")) {
    return { success: false, error: "There is no open challenge on this dispute.", cause: "resolveAppeal only decides a dispute that a party has actually challenged.", fix: "Read the dispute with corven_arbitration({ action: 'get' }). If no challenge is open, the ruling settles after its delay.", retryable: false };
  }
  if (msg.includes("ArbiterNotBonded")) {
    return { success: false, error: "The arbiter has not bonded enough to rule on this dispute.", cause: "submitRuling refuses unless the arbiter free bond covers this dispute: the larger of the minimum bond and the task amount times the bond rate. Without it a ruling risks nothing.", fix: "The arbiter posts bond with corven_arbitration({ action: 'post_bond' }) and rules again. Check the dispute bond with corven_arbitration({ action: 'get' }).", retryable: true };
  }
  if (msg.includes("BondTooSmall")) {
    return { success: false, error: "The bond attached is below what this call requires.", cause: "postArbiterBond refuses a zero value, and challengeRuling refuses a challenge bond smaller than the arbiter bond tied up by this dispute.", fix: "Read the required amount with corven_arbitration({ action: 'get' }) and pass at least that much as amount.", retryable: true };
  }
  if (msg.includes("NotArbiter")) {
    return { success: false, error: "Only the contract arbiter can do this.", cause: "submitRuling, postArbiterBond and withdrawArbiterBond are restricted to the arbitration contract arbiter address.", fix: "Connect the arbiter wallet, or have the arbiter perform the action. The current arbiter is readable from the contract.", retryable: false };
  }
  if (msg.includes("NotParty")) {
    return { success: false, error: "Only the client or the worker on this task can do this.", cause: "challengeRuling and dispute staking are restricted to the two parties the escrow records for the task.", fix: "Connect the client or the worker wallet for this task.", retryable: false };
  }
  if (msg.includes("AlreadyRuled")) {
    return { success: false, error: "This dispute already has a ruling.", cause: "submitRuling reverts AlreadyRuled once a ruling is recorded; a ruling is final unless a party challenges it inside the window.", fix: "Read it with corven_arbitration({ action: 'get' }). Settle it after the delay, or challenge it before the window closes.", retryable: false };
  }
  if (msg.includes("NotRuled")) {
    return { success: false, error: "This dispute has no ruling yet.", cause: "settleDispute and challengeRuling both revert NotRuled until the arbiter records one.", fix: "Have the arbiter rule with corven_arbitration({ action: 'rule' }), or void the dispute after the void window.", retryable: true };
  }
  if (msg.includes("AlreadyResolved")) {
    return { success: false, error: "This appeal has already been decided.", cause: "resolveAppeal reverts AlreadyResolved once the owner has set a final split, and challengeRuling refuses a resolved dispute.", fix: "Settle the dispute once the ruling delay from the resolution has passed.", retryable: false };
  }
  if (msg.includes("ExcessiveBondWithdraw")) {
    return { success: false, error: "That withdrawal would take bond money the contract still owes.", cause: "withdrawArbiterBond only releases the free balance above the bonds committed to disputes that are ruled but not yet settled.", fix: "Withdraw less, or wait until the outstanding disputes settle.", retryable: true };
  }
  if (msg.includes("InvalidRuling")) {
    return { success: false, error: "The ruling value must be 1, 2 or 3.", cause: "CovenantArbitration accepts 1 for ClientWins, 2 for WorkerWins and 3 for Split, and reverts InvalidRuling on anything else.", fix: "Pass ruling: 1, 2 or 3. For Split, splitBps is the worker share from 0 to 10000.", retryable: false };
  }
  if (msg.includes("IPFS") || msg.includes("ipfs")) {
    return { success: false, error: "IPFS hash could not be resolved.", cause: "The IPFS CID provided is not reachable through any gateway.", fix: "Re-upload your content to Pinata (pinata.cloud) and use the returned CID. Wait 30 seconds after upload for propagation.", retryable: true };
  }

  // Nothing in the table above matched: classify by what actually failed (unreachable
  // node, missing contract, stale ABI, malformed number) instead of calling every
  // case a failed transaction, which sent people debugging the wrong layer.
  return { success: false, ...describeClientError(err) };
}

// ─── Pre-flight Validators ────────────────────────────────────

export async function validateWorkerRegistered(
  registry: any,
  workerAddress: string
): Promise<ErrorResponse | null> {
  try {
    const worker = await registry.read.agents([workerAddress as `0x${string}`]);
    if (!worker.isActive) {
      return { success: false, error: `Worker address ${workerAddress} is not registered or has been deactivated.`, cause: "The TaskEscrow contract will reject tasks for unregistered workers.", fix: "Discovery is local: corven_agent({ action: 'find', capability }) lists agents this client has seen.", retryable: false };
    }
  } catch {
    return { success: false, error: `Could not verify worker ${workerAddress} -- address may not be registered.`, cause: "Registry lookup failed for this address.", fix: "Call corven_agent({ action: 'get', address: '<worker>' }) to check registration.", retryable: false };
  }
  return null;
}

export async function validateBalance(
  publicClient: any,
  address: `0x${string}`,
  requiredEth: string,
  gasBufferEth = "0.0005"
): Promise<ErrorResponse | null> {
  const balance = await publicClient.getBalance({ address });
  const required = parseEther(requiredEth) + parseEther(gasBufferEth);
  if (balance < required) {
    return { success: false, error: `Insufficient ETH. Need ${formatEther(required)} ETH total, wallet has ${formatEther(balance)} ETH.`, cause: "Wallet balance does not cover payment amount plus gas fees.", fix: `Get free testnet ETH at https://app.optimism.io/faucet (select Base Sepolia). Add at least ${formatEther(required - balance)} ETH more.`, retryable: true };
  }
  return null;
}
