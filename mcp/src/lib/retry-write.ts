/**
 * Writing to the escrow when the network is having a bad day.
 *
 * A verdict that is signed and recorded but never followed by completion leaves
 * the task Submitted with the money still in escrow, and the loop used to report
 * it as handled. The two failure shapes need opposite treatment:
 *
 * - A transport failure means the transaction never reached the chain. Nothing
 *   happened, so resending is safe, and it should be resent with backoff.
 * - A revert means the chain considered it and said no. Resending the same
 *   transaction produces the same revert, so it stops at once and is reported.
 *
 * Anything unrecognised is treated as transport but with the same bounded
 * attempt count, because an unknown error is not evidence that the write landed.
 */

export type WriteFailureKind = "transport" | "revert";

const TRANSPORT_PATTERNS = [
  /ECONNREFUSED/i,
  /ECONNRESET/i,
  /ETIMEDOUT/i,
  /ENOTFOUND/i,
  /EPIPE/i,
  /socket hang up/i,
  /fetch failed/i,
  /Request failed/i,
  /timed out/i,
  /timeout/i,
  /\b50[234]\b/,
  /\b429\b/,
  /rate limit/i,
  /nonce too low/i,
  /replacement transaction underpriced/i,
  /gateway/i,
];

const REVERT_PATTERNS = [
  /reverted/i,
  // Not /ContractFunctionExecutionError/: viem uses that name for the wrapper it
  // puts around a transport failure inside a contract call too, so treating it as
  // a revert made a 429 or a refused connection stop at the first attempt. A real
  // revert always says "reverted" in the same dump.
  /ContractFunctionRevertedError/,
  /execution reverted/i,
  /InvalidVerdictSignature/,
  /NotSubmitted/,
  /InsufficientStake/,
  /AlreadyRegistered/,
  /NotAuthorized/,
  /insufficient funds/i,
];

export function classifyWriteError(err: unknown): WriteFailureKind {
  const text = [
    err instanceof Error ? err.message : String(err),
    (err as { shortMessage?: string })?.shortMessage ?? "",
    (err as { details?: string })?.details ?? "",
    (err as { cause?: { message?: string } })?.cause?.message ?? "",
  ]
    .filter(Boolean)
    .join(" | ");
  // A revert can also carry a transport word ("Request failed: reverted"), so the
  // revert test runs first: the chain answered, and that answer is final.
  if (REVERT_PATTERNS.some((p) => p.test(text))) return "revert";
  if (TRANSPORT_PATTERNS.some((p) => p.test(text))) return "transport";
  return "transport";
}

/**
 * The same rule for a read. A transport failure is silence, so it is retried; a
 * revert is an answer, so it is not. The completion leg used to read the task
 * before writing and throw on the first transport failure, which left a task
 * Submitted with its verdict already on chain.
 */
export async function readWithRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const result = await writeWithRetry(fn, options);
  if (!result.ok) throw result.error;
  return result.value;
}

export interface RetryOptions {
  attempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  sleep?: (ms: number) => Promise<void>;
  onAttempt?: (attempt: number, kind: WriteFailureKind, error: unknown) => void;
}

export type RetryResult<T> =
  | { ok: true; value: T; attempts: number }
  | { ok: false; kind: WriteFailureKind; error: unknown; attempts: number };

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function writeWithRetry<T>(fn: () => Promise<T>, options: RetryOptions = {}): Promise<RetryResult<T>> {
  const attempts = options.attempts ?? 4;
  const base = options.baseDelayMs ?? 300;
  const max = options.maxDelayMs ?? 4000;
  const sleep = options.sleep ?? realSleep;
  let last: { kind: WriteFailureKind; error: unknown } | null = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const value = await fn();
      return { ok: true, value, attempts: attempt };
    } catch (error) {
      const kind = classifyWriteError(error);
      last = { kind, error };
      options.onAttempt?.(attempt, kind, error);
      // A revert is an answer from the chain: stop.
      if (kind === "revert" || attempt === attempts) break;
      const delay = Math.min(max, base * 2 ** (attempt - 1));
      await sleep(delay);
    }
  }

  return { ok: false, kind: last!.kind, error: last!.error, attempts: last ? attempts : 0 };
}
