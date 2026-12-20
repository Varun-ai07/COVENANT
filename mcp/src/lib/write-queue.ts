/**
 * One signer, one transaction at a time.
 *
 * Two jobs scored at once used to send two verdicts from the same wallet in the
 * same instant. Both took the same nonce, the node accepted one and rejected the
 * other with "replacement transaction underpriced", and the loop logged it and
 * moved on — so a worker's verdict never reached the chain and their payment sat
 * in escrow while the run looked finished. The queue makes that impossible: a
 * write starts only after the previous one has settled, and the wallet fetches a
 * fresh nonce for each.
 *
 * A nonce error that still arrives is a symptom of someone else writing from the
 * same key, so it is retried with backoff rather than reported as a failure of
 * the task.
 */

export class SignerQueue {
  private tail: Promise<unknown> = Promise.resolve();

  /** Queue a write. Rejections do not poison the queue for later writes. */
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}

const NONCE_SYMPTOMS = [/replacement transaction underpriced/i, /nonce too low/i, /nonce has already been used/i, /already known/i];

export function isNonceSymptom(err: unknown): boolean {
  const text = [
    err instanceof Error ? err.message : String(err),
    (err as { details?: string })?.details ?? "",
    (err as { shortMessage?: string })?.shortMessage ?? "",
  ]
    .filter(Boolean)
    .join(" | ");
  return NONCE_SYMPTOMS.some((p) => p.test(text));
}

/**
 * Send through the queue, retrying the errors that mean "another writer took
 * this nonce". The retry is a fresh call, so the wallet asks the node for the
 * nonce again instead of reusing the one that lost.
 */
export async function sendSerialised<T>(
  queue: SignerQueue,
  send: () => Promise<T>,
  options: { attempts?: number; sleep?: (ms: number) => Promise<void>; onRetry?: (attempt: number, err: unknown) => void } = {}
): Promise<T> {
  const attempts = options.attempts ?? 4;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await queue.run(send);
    } catch (err) {
      lastError = err;
      if (!isNonceSymptom(err) || attempt === attempts) break;
      options.onRetry?.(attempt, err);
      await sleep(250 * attempt);
    }
  }
  throw lastError;
}
