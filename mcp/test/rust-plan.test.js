/**
 * A crate that cannot be fetched is not a crate that does not build.
 *
 * `corpus-compare` runs every case with `install: false`, so a crate that declares
 * a dependency cannot resolve it: `cargo build --offline` against an empty
 * CARGO_HOME fails on the missing crate, not on the code. Recording that as a build
 * failure scores an honest deliverable into the fail band for the network this run
 * does not have.
 *
 * The refusal is read from the manifest, never from cargo's stderr, because the
 * manifest is where the fact lives: a dependency section is the reason no crate can
 * be resolved offline. The Rust engine refuses with the same code and the same
 * reason, so the two cannot disagree about what happened.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoreRepository } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
function crate(toml) {
    const dir = mkdtempSync(join(tmpdir(), "covenant-rust-plan-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "lib.rs"), "pub fn one() -> i32 { 1 }\n");
    writeFileSync(join(dir, "Cargo.toml"), toml);
    return dir;
}
test("a crate with dependencies is refused, not failed, when the run does not install", async () => {
    const dir = crate('[package]\nname = "d"\nversion = "0.1.0"\nedition = "2021"\n\n[dependencies]\nitoa = "1"\n');
    try {
        const result = await scoreRepository(dir, { repoUrl: "case:rust-plan", install: false });
        assert.equal(result.band, "inconclusive", `a build that could not be attempted is not a failure: ${result.band}`);
        assert.equal(result.refusalCode, "dependencies_unavailable", "the refusal names the reason");
        assert.match(String(result.inconclusiveReason), /declares dependencies/, "and says why in words");
        assert.equal(result.gates.length, 0, "no gate ran, so no gate can say the tree is broken");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("a crate with no dependencies is still planned", async () => {
    const dir = crate('[package]\nname = "d"\nversion = "0.1.0"\nedition = "2021"\n');
    try {
        const result = await scoreRepository(dir, { repoUrl: "case:rust-plan", install: false });
        assert.notEqual(result.refusalCode, "dependencies_unavailable", "nothing to fetch, nothing to refuse");
        assert.ok(result.gates.length > 0, "the tree was judged");
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
