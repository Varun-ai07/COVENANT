// Shared by every reporter: one JSON line per event, on the descriptor the
// verifier opened for it. The verifier reads that pipe; the deliverable has no
// path to a file it can rewrite afterwards.
import { writeSync } from "node:fs";

export const FD = Number(process.env.COVENANT_EVIDENCE_FD || 3);
export const TOKEN = process.env.COVENANT_EVIDENCE_TOKEN || "";

export function emit(event) {
  try {
    writeSync(FD, JSON.stringify({ v: 1, k: TOKEN, ...event }) + "\n");
  } catch {
    // A closed pipe means the verifier gave up; nothing to report to.
  }
}
