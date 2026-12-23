/**
 * What a task's state means for a call that needs it Submitted.
 *
 * CovenantEscrow raises NotSubmitted for every status other than Submitted:
 * completeTask, claimVerifiedTask, submitVerdict and rejectByVerdict all gate on
 * it. The tool used to answer every one of those with "The task has no submission
 * yet. Have the worker submit first", which is true for a Funded task and wrong
 * for the rest. The case that cost a live run: a task that had already completed
 * and paid out, where the worker's claim was answered by telling it to submit
 * work that existed and had been paid for.
 *
 * A refusal here names the state the task is actually in and the action that
 * state allows, so the caller's next move is one the chain will accept. The tool
 * reads the status before it acts, so it can say this without guessing; where the
 * status is genuinely unknown (the escrow's own revert, decoded from an error
 * string) the fallback says only what is true and instructs nobody to submit.
 */
import type { ClientError } from "./clientErrors.js";

// CovenantEscrow TaskStatus, in declaration order.
// None, Created, Funded, Submitted, Disputed, Completed, Failed, Cancelled, Settled.
// Settled is appended by the contract so the older slots keep their values; a
// disputed task closed by the arbiter lands here, not on Completed or Failed.
export const TASK_STATUS = [
  "None",
  "Created",
  "Funded",
  "Submitted",
  "Disputed",
  "Completed",
  "Failed",
  "Cancelled",
  "Settled",
] as const;

/** The one status every call in this family accepts. */
export const SUBMITTED = 3;

export function taskStatusName(status: unknown): string {
  const n = Number(status);
  if (!Number.isInteger(n) || n < 0 || n >= TASK_STATUS.length) return `Unknown (${String(status)})`;
  return TASK_STATUS[n];
}

function isKnown(status: unknown): boolean {
  const n = Number(status);
  return Number.isInteger(n) && n >= 0 && n < TASK_STATUS.length;
}

/** The verb the refused call was trying to do, for a sentence that reads right. */
function verbFor(action: string): string {
  if (action === "claim") return "claim";
  if (action === "verify") return "release";
  if (action === "submit_verdict") return "record a verdict";
  return "do this";
}

interface StateMeaning {
  /** What being in this state means for the money and the work. */
  what: string;
  /** The action this state does allow. */
  allowed: string;
}

function meaningFor(status: number, taskId: string): StateMeaning {
  switch (status) {
    case 0:
      return {
        what: "no task with that id exists on the escrow",
        allowed: "Check the id with corven_task({ action: 'list' }), then retry with an id that exists.",
      };
    case 1:
      return {
        what: "it has been created but the client has not funded it, so there is no escrow to pay out",
        allowed: `The client funds it with corven_task({ action: 'fund', taskId: ${taskId}, payment: '<amount>', confirm: true }).`,
      };
    case 2:
      return {
        what: "it is funded and the worker has not submitted anything yet",
        allowed: `The worker submits with corven_task({ action: 'submit', taskId: ${taskId}, deliverableHash: '<repo URL>', commit: '<40 hex>', confirm: true }). If the deadline has already passed with no submission, the client reclaims it instead with corven_task({ action: 'refund', taskId: ${taskId}, confirm: true }), which refundExpiredTask allows only on a funded task and which closes it as Cancelled.`,
      };
    case 4:
      return {
        what: "it is disputed, so the escrow has frozen the money until the arbiter rules",
        allowed: "Read the dispute with corven_arbitration({ action: 'get' }). The arbiter rules and the dispute settles; this call is not the way the money moves.",
      };
    case 5:
      return {
        what: "it is completed: the work was submitted, a verdict passed and the escrow paid out",
        allowed: `Nothing further moves money on this task. Read the record with corven_task({ action: 'get', taskId: ${taskId} }) and the verdict with corven_task({ action: 'verdict', taskId: ${taskId} }).`,
      };
    case 6:
      // Failed is failTask's status, and failTask is owner, arbitration or
      // settlement only: it pays the client back inside the same call, so the
      // escrow is already empty by the time anyone reads this state. The deadline
      // path is not this one - refundExpiredTask needs a funded task and closes it
      // as Cancelled - so pointing a Failed task at refund would send the caller
      // into NotActionable.
      return {
        what: "it failed: the owner, the arbiter or settlement closed it, and failTask returned the escrow to the client in that same call",
        allowed: `The money has already gone back to the client, so there is nothing left to reclaim and a refund call on this task reverts NotActionable. Read it with corven_task({ action: 'get', taskId: ${taskId} }) and its verdict with corven_task({ action: 'verdict', taskId: ${taskId} }).`,
      };
    case 7:
      return {
        what: "it was cancelled and the escrow went back to the client",
        allowed: `Nothing is left to pay out. Read it with corven_task({ action: 'get', taskId: ${taskId} }).`,
      };
    case 8:
      return {
        what: "it was settled through arbitration, which already split the escrow between the parties",
        allowed: `Nothing is left to pay out. Read the outcome with corven_task({ action: 'get', taskId: ${taskId} }).`,
      };
    default:
      return {
        what: "it is not in a Submitted state",
        allowed: `Read the status with corven_task({ action: 'get', taskId: ${taskId} }) and pick the action that state allows.`,
      };
  }
}

/**
 * The refusal for a call that needs a Submitted task, when the caller knows the
 * status. Returns null when the task is Submitted: that call should go ahead and
 * let the escrow decide the rest.
 */
export function notSubmittedRefusal(
  status: unknown,
  options: { taskId: string | number | bigint; action?: string }
): ClientError | null {
  const action = options.action ?? "release";
  const taskId = String(options.taskId);

  if (!isKnown(status)) {
    // A status we could not read is not evidence of any particular state, so the
    // fallback says only what the revert itself established.
    return unknownStateRefusal(action);
  }
  const n = Number(status);
  if (n === SUBMITTED) return null;

  const name = taskStatusName(n);
  const { what, allowed } = meaningFor(n, taskId);
  return {
    error: `Task #${taskId} is ${name}, not Submitted, so there is nothing to ${verbFor(action)}.`,
    cause: `CovenantEscrow raises NotSubmitted for every status except Submitted, and this task is ${name}: ${what}.`,
    fix: allowed,
    retryable: false,
  };
}

/**
 * The refusal for the escrow's own NotSubmitted revert, where the status was not
 * known at the point of the call. It says the state is not Submitted and sends
 * the caller to read it; it does not tell anyone to submit, because the task may
 * already have been submitted, completed or settled.
 */
export function unknownStateRefusal(action = "release"): ClientError {
  return {
    error: `The escrow refused this call because the task is not in a Submitted state, so there was nothing to ${verbFor(action)}.`,
    cause:
      "CovenantEscrow raises NotSubmitted for every status other than Submitted: a verdict can only be recorded, and a task completed or claimed, while the work is submitted. The status at the moment of the call is the one that counts, and it may be any of Created, Funded, Disputed, Completed, Failed, Cancelled or Settled.",
    fix:
      "Read the task with corven_task({ action: 'get', taskId }) to see the state it is actually in, then take the action that state allows. Do not submit again unless the status reads Funded.",
    retryable: false,
  };
}
