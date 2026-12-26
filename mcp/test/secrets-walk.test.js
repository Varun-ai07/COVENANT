/**
 * Which directories a credential can hide in.
 *
 * The secrets scan reads one list of directories it does not open - version
 * control, the dependency trees and the verifier's own scratch - and nothing else.
 * `dist`, `build`, `target`, `coverage`, `.next` and `.cache` are the tree's own
 * output: a key in one of them was committed just as much as a key in `src/`, and
 * "usually gitignored" is the assumption that makes a committed one invisible.
 *
 * The list is matched as a path segment at any depth, because the walk is
 * recursive: a rule anchored at the root skips `node_modules/` at the top and reads
 * `pkg/node_modules/`. The Rust engine carries the same six names in
 * `SECRET_SKIP_SEGMENTS`, so the two cannot disagree about which files a credential
 * can hide in - which they did, in both directions, before this.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { scanForSecrets } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
const KEY = ["sk_", "live_", "51H8xQ2eZvKYlo2C9pQrStUvW"].join("");
function treeWith(files) {
    const dir = mkdtempSync(join(tmpdir(), "covenant-secrets-walk-"));
    for (const [rel, body] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, rel)), { recursive: true });
        writeFileSync(join(dir, rel), body);
    }
    return dir;
}
test("a key in build output is a finding", async () => {
    for (const rel of ["pkg/dist/app.js", "pkg/build/app.js", "pkg/target/debug/app.js", "pkg/.next/static/chunk.js"]) {
        const dir = treeWith({ [rel]: `export const K = "${KEY}";\n` });
        try {
            const found = await scanForSecrets(dir, []);
            assert.ok(found.some((f) => f.file === rel), `a key in ${rel} is committed too: ${JSON.stringify(found)}`);
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});
test("a key in a dependency tree is not the deliverable's leak", async () => {
    for (const rel of ["vendor/lib.php", "pkg/vendor/lib.php", "pkg/node_modules/dep/index.js", "venv/lib/site.py", ".covenant/state.json"]) {
        const dir = treeWith({ [rel]: `export const K = "${KEY}";\n` });
        try {
            const found = await scanForSecrets(dir, []);
            assert.equal(found.length, 0, `${rel} is not the deliverable's own source: ${JSON.stringify(found)}`);
        }
        finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }
});
