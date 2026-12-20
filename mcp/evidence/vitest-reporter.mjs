// Vitest reporter that streams per-test results to the verifier's pipe.
import { emit } from "./_emit.mjs";

const state = (test) => {
  const r = typeof test.result === "function" ? test.result() : test.result;
  const s = r?.state ?? "failed";
  return s === "passed" || s === "pass" ? "pass" : s === "skipped" || s === "pending" || s === "todo" ? "skip" : "fail";
};

const counts = { total: 0, passed: 0, failed: 0, skipped: 0 };

export default class EvidenceReporter {
  onTestCaseResult(test) {
    const status = state(test);
    counts.total++;
    if (status === "pass") counts.passed++;
    else if (status === "skip") counts.skipped++;
    else counts.failed++;
    emit({
      t: "case",
      id: `${test.module?.moduleId ?? test.file?.name ?? "?"}::${test.name}`,
      status,
      ms: Math.round((typeof test.result === "function" ? test.result()?.duration : test.result?.duration) ?? 0),
    });
  }
  onTestRunEnd() {
    emit({ t: "end", ...counts });
  }
}
