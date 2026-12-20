// Jest reporter that streams per-test results to the verifier's pipe.
const { writeSync } = require("node:fs");
const FD = Number(process.env.COVENANT_EVIDENCE_FD || 3);
const TOKEN = process.env.COVENANT_EVIDENCE_TOKEN || "";
const emit = (event) => {
  try {
    writeSync(FD, JSON.stringify(Object.assign({ v: 1, k: TOKEN }, event)) + "\n");
  } catch {}
};
class EvidenceReporter {
  onTestCaseResult(test, result) {
    const status = result.status === "passed" ? "pass" : result.status === "pending" || result.status === "skipped" || result.status === "todo" ? "skip" : "fail";
    emit({ t: "case", id: `${result.testFilePath ?? "?"}::${result.fullName ?? test}`, status, ms: Math.round(result.duration ?? 0) });
  }
  onRunComplete(_contexts, results) {
    emit({
      t: "end",
      total: results.numTotalTests ?? 0,
      passed: results.numPassedTests ?? 0,
      failed: results.numFailedTests ?? 0,
      skipped: (results.numPendingTests ?? 0) + (results.numTodoTests ?? 0),
    });
  }
}
module.exports = EvidenceReporter;
