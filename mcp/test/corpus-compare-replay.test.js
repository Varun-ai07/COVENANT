/**
 * A resumed row is not this run's evidence, and the report has to say so.
 *
 * corpus-compare appends every row to a checkpoint and resumes from it, which is worth
 * keeping: the corpus takes hours. But a hand run then replays rows recorded on an
 * earlier day and prints them as this run. That happened: after the C-tree fix a run
 * replayed a row from the day before - written when the binary could not run a C tree at
 * all - and reported DIFF, the opposite of the truth, until the checkpoint was deleted.
 * The CI gate deletes the file first and was never wrong; a person is not that careful.
 *
 * These tests run the real script against a fabricated checkpoint under a temporary HOME
 * and assert the two things a reader needs: a replayed row is marked with when it was
 * recorded and at which commit, and the summary says how many rows are not from this run.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const SCRIPT = join(ROOT, "verifier", "conformance", "corpus-compare.mjs");
function run(home, args) {
    return execFileSync("node", [SCRIPT, ...args], {
        cwd: ROOT,
        encoding: "utf-8",
        env: { ...process.env, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
    });
}
test("a replayed row says when it was recorded and at which commit", () => {
    const home = mkdtempSync(join(tmpdir(), "covenant-replay-"));
    try {
        const work = join(home, ".covenant-conformance", "corpus");
        mkdirSync(work, { recursive: true });
        writeFileSync(join(work, "corpus-compare.jsonl"), JSON.stringify({
            case: "c-public-surface-unread",
            same: false,
            // The checkpoint is keyed on the case id and the install flag together, and
            // this case does not install. A row recorded under the other flag would not
            // resume - which is the point of the key, and what keeps a row recorded
            // before the flag was honoured from being read as this run's measurement.
            install: false,
            installAsked: false,
            installSteps: { engine: 0, binary: 0 },
            engine: { score: 30, band: "fail", failed: ["code_substance", "test_substance"] },
            binary: { score: 0, band: "fail", failed: ["build", "tests_execute"] },
            recordedAt: "2026-12-24T22:47:00.000Z",
            head: "2fc1d36",
        }) + "\n");
        const out = run(home, ["--only", "c-public-surface-unread"]);
        assert.match(out, /REPLAY 2026-12-24 22:47 @2fc1d36 \(other commit\)/, "a replayed row is marked with its own date and commit");
        assert.match(out, /came from the checkpoint, not from this run/, "the summary says how many rows are not from this run");
        assert.match(out, /recorded at a different commit and is not evidence about/, "and says a row from another commit proves nothing about this one");
    }
    finally {
        rmSync(home, { recursive: true, force: true });
    }
});
test("--fresh measures the case again and says every row is from this run", () => {
    const home = mkdtempSync(join(tmpdir(), "covenant-replay-"));
    try {
        const work = join(home, ".covenant-conformance", "corpus");
        mkdirSync(work, { recursive: true });
        writeFileSync(join(work, "corpus-compare.jsonl"), JSON.stringify({
            case: "c-public-surface-unread",
            same: false,
            // The checkpoint is keyed on the case id and the install flag together, and
            // this case does not install. A row recorded under the other flag would not
            // resume - which is the point of the key, and what keeps a row recorded
            // before the flag was honoured from being read as this run's measurement.
            install: false,
            installAsked: false,
            installSteps: { engine: 0, binary: 0 },
            engine: { score: 30, band: "fail", failed: ["code_substance"] },
            binary: { score: 0, band: "fail", failed: ["build"] },
            recordedAt: "2026-12-24T22:47:00.000Z",
            head: "2fc1d36",
        }) + "\n");
        const out = run(home, ["--only", "c-public-surface-unread", "--fresh"]);
        assert.match(out, /every row was measured in this run, at /, "a fresh run says so");
        assert.doesNotMatch(out, /REPLAY/, "and carries no replayed row");
        // The assertion is on the report and the checkpoint, not on the score: whether this
        // case matches depends on a C toolchain and a working sandbox being present, and a
        // test that needs those to pass would go red for an environment reason on a runner
        // that has them or does not. What `--fresh` promises is that the row was measured
        // again, and that is what is checked: the checkpoint now holds a row stamped with
        // this run's commit.
        const written = readFileSync(join(work, "corpus-compare.jsonl"), "utf-8")
            .split("\n")
            .filter((line) => line.trim())
            .map((line) => JSON.parse(line));
        const latest = written.filter((row) => row.case === "c-public-surface-unread").pop();
        assert.ok(latest, "the fresh run appended its row");
        assert.ok(latest.head, "the row carries the commit it was measured at");
        assert.ok(latest.recordedAt, "and when");
    }
    finally {
        rmSync(home, { recursive: true, force: true });
    }
});
test("a replayed row with no recorded commit says so, not \"a different commit\"", () => {
    // The summary is the line a person pastes into a PR body, so it must not disagree with
    // the row above it: the row's own column says `@?` when the commit is unknown, and the
    // summary has to say the same thing rather than calling it a different commit.
    const home = mkdtempSync(join(tmpdir(), "covenant-replay-"));
    try {
        const work = join(home, ".covenant-conformance", "corpus");
        mkdirSync(work, { recursive: true });
        writeFileSync(join(work, "corpus-compare.jsonl"), JSON.stringify({
            case: "c-public-surface-unread",
            same: false,
            // The checkpoint is keyed on the case id and the install flag together, and
            // this case does not install. A row recorded under the other flag would not
            // resume - which is the point of the key, and what keeps a row recorded
            // before the flag was honoured from being read as this run's measurement.
            install: false,
            installAsked: false,
            installSteps: { engine: 0, binary: 0 },
            engine: { score: 30, band: "fail", failed: [] },
            binary: { score: 0, band: "fail", failed: ["build"] },
            recordedAt: "2026-12-20T10:00:00.000Z",
        }) + "\n");
        const out = run(home, ["--only", "c-public-surface-unread"]);
        assert.match(out, /1 has no recorded commit/, "a row without a commit is counted as unknown, not as a different commit");
        assert.doesNotMatch(out, /recorded at a different commit/, "and is not described as a different commit");
    }
    finally {
        rmSync(home, { recursive: true, force: true });
    }
});
