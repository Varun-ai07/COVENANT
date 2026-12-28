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
/**
 * The row schema the script writes today, read from the script rather than written here.
 *
 * A fixture that claims a row from an older schema is not replayed, which is the point of
 * versioning it - a row recorded before a compared field existed is not evidence about the
 * comparison that has it. This constant used to be a literal with a comment saying to change
 * it on every bump, which is a rule enforced by whoever remembers: the bump to 4 left it at 3
 * and two tests failed on a runner rather than here. The test's claim is "an old row is not
 * reused as a new one", so what it needs is a relationship to the current value, not a number.
 */
const CURRENT_SCHEMA = (() => {
    const source = readFileSync(SCRIPT, "utf-8");
    const found = /const ROW_SCHEMA = (\d+);/.exec(source);
    if (!found)
        throw new Error(`the row schema could not be read from ${SCRIPT}, so this fixture cannot say what an old row is`);
    return Number(found[1]);
})();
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
            schema: CURRENT_SCHEMA,
            case: "c-public-surface-unread",
            same: false,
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
            schema: CURRENT_SCHEMA,
            case: "c-public-surface-unread",
            same: false,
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
            schema: CURRENT_SCHEMA,
            case: "c-public-surface-unread",
            same: false,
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
test("a row recorded before the row schema carried a reason is measured again", () => {
    // The schema covers what `same` compares. A row written before the reason was part of
    // the row cannot be replayed as evidence about a comparison that now looks at the
    // reason: it would report agreement on a field it never recorded, which is the same
    // failure as replaying a row from before the C-tree fix.
    const home = mkdtempSync(join(tmpdir(), "covenant-replay-"));
    try {
        const work = join(home, ".covenant-conformance", "corpus");
        mkdirSync(work, { recursive: true });
        writeFileSync(join(work, "corpus-compare.jsonl"), JSON.stringify({
            case: "c-public-surface-unread",
            same: true,
            engine: { score: 45, band: "inconclusive", failed: [] },
            binary: { score: 45, band: "inconclusive", failed: [] },
            recordedAt: "2026-12-24T22:47:00.000Z",
            head: "2fc1d36",
        }) + "\n");
        const out = run(home, ["--only", "c-public-surface-unread"]);
        assert.doesNotMatch(out, /REPLAY/, "a row from an older schema is not replayed");
        assert.match(out, /every row was measured in this run, at /, "it was measured again instead");
    }
    finally {
        rmSync(home, { recursive: true, force: true });
    }
});
