import { formatEther, parseEther } from "viem";
import { ClientInputError, describeClientError } from "./clientErrors.js";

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
    return { success: false, error: "Registration failed: wallet does not have enough ETH for the stake deposit.", cause: "The wallet needs at least 0.001 ETH for the stake plus ~0.0002 ETH for gas.", fix: "Get free testnet ETH at https://app.optimism.io/faucet (select Base Sepolia). Then retry corven_register_agent.", retryable: true };
  }
  if (msg.includes("AlreadyRegistered")) {
    return { success: false, error: "This wallet address is already registered as an agent.", cause: "corven_register_agent can only be called once per wallet address.", fix: "Use corven_get_agent with this wallet address to see the existing profile.", retryable: false };
  }
  if (msg.includes("AgentNotActive") || msg.includes("NotRegistered")) {
    return { success: false, error: "The specified agent address is not registered or has been deactivated.", cause: "Either the wallet has never called corven_register_agent, or the agent was deactivated.", fix: "Call corven_get_agent with the address to check status. If not registered, call corven_register_agent first.", retryable: false };
  }
  if (msg.includes("InvalidStatus")) {
    return { success: false, error: "This operation cannot be performed on a task in its current status.", cause: "Each task function is only valid at specific lifecycle states.", fix: "Call corven_get_task to see the current status. Funded -> corven_submit_work. Submitted -> corven_verify_task or corven_dispute_task.", retryable: false };
  }
  if (msg.includes("DeadlinePassed")) {
    return { success: false, error: "The task deadline has already passed.", cause: "The Unix timestamp deadline set when the task was created has elapsed.", fix: "The task is now in Failed state. Call corven_get_task to confirm. If the worker submitted before deadline, call corven_dispute_task.", retryable: false };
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
    return { success: false, error: "The verdict was not signed by the escrow's verifier address.", cause: "The escrow recovers the signer from the signature and compares it to its configured verifier; a different key, a different chain, or a different deliverable hash all fail.", fix: "Check that the signature was produced over (taskId, worker, deliverableHash, score, nonce, issuedAt) for this chain and this escrow, by the wallet the escrow lists as verifier.", retryable: false };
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
  if (msg.includes("NotSubmitted")) {
    return { success: false, error: "The task has no submission yet.", cause: "A verdict can only be recorded for a Submitted task, and the worker can only claim one that is Submitted.", fix: "Have the worker submit first with corven_task({ action: 'submit' }).", retryable: false };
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
    return { success: false, error: "You cannot hire yourself as the worker for your own task.", cause: "The client and worker wallet addresses must be different.", fix: "Call corven_find_workers to find a different registered agent.", retryable: false };
  }
  if (msg.includes("TaskNotFound") || msg.includes("task not found")) {
    return { success: false, error: "No task found with that ID.", cause: "The taskId does not exist on this contract.", fix: "Call corven_get_client_tasks or corven_get_worker_tasks with your wallet address to find valid task IDs.", retryable: false };
  }
  if (msg.includes("BidAlreadySubmitted")) {
    return { success: false, error: "You have already submitted a bid on this task.", cause: "Only one bid per worker per open task is allowed.", fix: "Call corven_get_bid to see your existing bid. To change your offer, call corven_withdraw_bid first, then resubmit.", retryable: false };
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
      return { success: false, error: `Worker address ${workerAddress} is not registered or has been deactivated.`, cause: "The TaskEscrow contract will reject tasks for unregistered workers.", fix: "Call corven_find_workers with the required capability to find registered workers.", retryable: false };
    }
  } catch {
    return { success: false, error: `Could not verify worker ${workerAddress} -- address may not be registered.`, cause: "Registry lookup failed for this address.", fix: "Call corven_get_agent with the worker address to check registration.", retryable: false };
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
