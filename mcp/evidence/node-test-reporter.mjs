// node --test reporter that streams per-test results to the verifier's pipe.
import { emit } from "./_emit.mjs";

export default async function* evidenceReporter(source) {
  const counts = { total: 0, passed: 0, failed: 0, skipped: 0 };
  for await (const event of source) {
    if (event.type === "test:pass" || event.type === "test:fail") {
      const skip = event.data?.skip !== undefined || event.data?.todo !== undefined;
      const status = skip ? "skip" : event.type === "test:pass" ? "pass" : "fail";
      counts.total++;
      if (status === "pass") counts.passed++;
      else if (status === "skip") counts.skipped++;
      else counts.failed++;
      emit({ t: "case", id: event.data?.name ?? "?", status, ms: Math.round((event.data?.duration_ms ?? 0)) });
    }
    if (event.type === "test:summary") emit({ t: "end", ...counts });
  }
  emit({ t: "end", ...counts });
}
