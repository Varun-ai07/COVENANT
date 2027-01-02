// Each engine's matcher must not fire on its own source.
//
// A detector that scans source always contains the strings it looks for, and this repository is
// inside every tree it scans. That is not hypothetical: the PEM headers in the shape table were
// live credentials to the gate, the release proof failed the tree it was releasing, and the fix was
// to store them as labels and a template. This is the check that keeps that from coming back, and
// it is the same rule the Rust engine already carries as
// secrets_tests::secrets_do_not_fire_on_their_own_pattern_source.
//
// The files it reads are the matcher sources themselves - both engines and the table - copied into
// a directory of their own so the check measures the matcher against its own text and not against
// the rest of the repository, where planted fixtures live on purpose.
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..", "..");

const SOURCES = [
  "mcp/src/lib/verify.ts",
  "mcp/src/lib/secret-shapes.ts",
  "verifier/engine-rs/src/main.rs",
  "verifier/shared/secret-shapes.json",
  "verifier/shared/published-dev-keys.json",
];

const enginePath = join(ROOT, "mcp", "dist", "lib", "verify.js");
if (!existsSync(enginePath)) {
  console.error("mcp/dist is not built, so the TypeScript matcher cannot be measured. Build it first.");
  process.exit(2);
}
const { scanForSecrets } = await import(enginePath);

const work = mkdtempSync(join(tmpdir(), "covenant-self-scan-"));
try {
  for (const rel of SOURCES) {
    const from = join(ROOT, rel);
    if (!existsSync(from)) {
      console.error(`missing source: ${rel}. The self-scan must read every matcher source, so a missing one is a failure rather than a skip.`);
      process.exit(1);
    }
    const to = join(work, rel);
    mkdirSync(dirname(to), { recursive: true });
    cpSync(from, to);
  }
  const findings = await scanForSecrets(work, SOURCES);
  const live = findings.filter((f) => (f.severity ?? "high") === "high");
  if (live.length) {
    console.error(
      `FAIL: the matcher fires on its own source - ${live
        .map((f) => `${f.file}:${f.line} (${f.rule})`)
        .join(", ")}. A detector that flags its own pattern text fails every tree that is a detector, and this repository is inside every tree it scans.`,
    );
    process.exit(1);
  }
  console.log(
    `ok: ${SOURCES.length} matcher source(s) read by the TypeScript engine with ${findings.length} finding(s) and ${live.length} live`,
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
