// Mocha reporter that streams per-test results to the verifier's pipe.
// CommonJS on purpose: mocha constructs the reporter with `new`, and a CJS
// module.exports is what its loader hands back unchanged.
const { writeSync } = require("node:fs");

const FD = Number(process.env.COVENANT_EVIDENCE_FD || 3);
const TOKEN = process.env.COVENANT_EVIDENCE_TOKEN || "";

function emit(event) {
  try {
    writeSync(FD, JSON.stringify(Object.assign({ v: 1, k: TOKEN }, event)) + "\n");
  } catch {}
}

module.exports = class EvidenceReporter {
  constructor(runner) {
    const counts = { total: 0, passed: 0, failed: 0, skipped: 0 };
    runner.on("pass", (test) => {
      counts.total++;
      counts.passed++;
      emit({ t: "case", id: test.fullTitle(), status: "pass", ms: Math.round(test.duration ?? 0) });
    });
    runner.on("fail", (test) => {
      counts.total++;
      counts.failed++;
      emit({ t: "case", id: test.fullTitle(), status: "fail", ms: Math.round(test.duration ?? 0) });
    });
    runner.on("pending", (test) => {
      counts.total++;
      counts.skipped++;
      emit({ t: "case", id: test.fullTitle(), status: "skip", ms: 0 });
    });
    runner.on("end", () => emit({ t: "end", ...counts }));
  }
};
