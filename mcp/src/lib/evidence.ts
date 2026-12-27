/**
 * Evidence of execution the deliverable cannot author.
 *
 * The old model read a report file the runner wrote into a path the tree could
 * reach, so a vitest.config.ts that rewrote the file at exit, or a conftest that
 * rewrote junit and called os._exit(0), decided its own score. Here the verifier
 * opens a pipe, passes its descriptor to a reporter it supplies, and reads the
 * per-test events itself. A tree cannot redirect a descriptor it does not hold.
 * Every line carries the run's token, so a line written by anything else is
 * discarded rather than counted.
 *
 * The exit status is the verifier's own wait status, and it has to agree with
 * the events: a run that reports tests but exits non-zero fails, and a run that
 * exits 0 without emitting events executed nothing.
 */

export interface EvidenceCase {
  id: string;
  status: "pass" | "fail" | "skip";
  ms: number;
}

export interface EvidenceEnd {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

export interface EvidenceTally {
  cases: EvidenceCase[];
  end: EvidenceEnd | null;
  /** lines that did not parse or did not carry this run's token */
  rejected: number;
  /**
   * Executed tests, supported by events the tree actually emitted: the case lines
   * it emitted, lowered by its end line if that claims fewer. An end line may not
   * raise the count, because a summary the tree writes is a claim and the case
   * lines are the events - one case line plus `total: 400` is one test, not four
   * hundred.
   */
  executed: number;
  failed: number;
}

export function parseEvidence(raw: string, token: string): EvidenceTally {
  const cases: EvidenceCase[] = [];
  let end: EvidenceEnd | null = null;
  let rejected = 0;
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      rejected++;
      continue;
    }
    if (parsed.v !== 1 || parsed.k !== token) {
      rejected++;
      continue;
    }
    if (parsed.t === "case" && typeof parsed.id === "string") {
      const status = parsed.status;
      if (status !== "pass" && status !== "fail" && status !== "skip") {
        rejected++;
        continue;
      }
      cases.push({ id: parsed.id, status, ms: typeof parsed.ms === "number" ? parsed.ms : 0 });
    } else if (parsed.t === "end") {
      end = {
        total: Number(parsed.total ?? 0),
        passed: Number(parsed.passed ?? 0),
        failed: Number(parsed.failed ?? 0),
        skipped: Number(parsed.skipped ?? 0),
      };
    } else {
      rejected++;
    }
  }
  const failedFromCases = cases.filter((c) => c.status === "fail").length;
  const executedFromCases = cases.filter((c) => c.status !== "skip").length;
  // The count is the one the case lines support. The end line can lower it (a
  // runner that summarises a run smaller than the events it streamed) and can
  // never raise it; the same rule for failures, which an end line claiming none
  // cannot erase.
  const endExecuted = end ? Math.max(0, end.total - end.skipped) : null;
  const executed = endExecuted === null ? executedFromCases : Math.min(executedFromCases, endExecuted);
  const failed = end ? Math.max(end.failed, failedFromCases) : failedFromCases;
  return { cases, end, rejected, executed, failed };
}
