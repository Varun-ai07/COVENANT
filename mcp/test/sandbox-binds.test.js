/**
 * One bind list, two engines.
 *
 * The TypeScript sandbox and the Rust engine mount a set of read-only host paths. They
 * kept separate lists, and the lists drifted: the binary mounted /etc/nsswitch.conf and
 * /etc/ld.so.cache and the TypeScript sandbox did not, so a toolchain that reads either
 * worked in one engine and failed in the other - the same failure that made `/usr/bin/cc`
 * dangle before /etc/alternatives was added.
 *
 * The list is now one file, `mcp/src/lib/sandbox-binds.json`, read here and embedded by
 * the Rust engine. These tests hold both halves of that: the sandbox actually mounts what
 * the file lists, and neither source file carries a hardcoded /etc path that the file
 * does not know about - which is how the lists drifted in the first place.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test as nodeTest } from "node:test";
import { fileURLToPath } from "node:url";
import SANDBOX_BINDS from "../src/lib/sandbox-binds.json" with { type: "json" };
import { runIsolated, sandboxAvailable } from "../src/lib/sandbox.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
const HERE = dirname(fileURLToPath(import.meta.url));
test("the sandbox mounts every path the shared list names", () => {
    if (!sandboxAvailable())
        return;
    const paths = [...SANDBOX_BINDS.base, ...SANDBOX_BINDS.optional];
    const script = paths
        .map((p) => `if [ -e ${p} ]; then echo "${p} yes"; else echo "${p} no"; fi`)
        .join("; ");
    const result = runIsolated("sh", ["-c", script], { cwd: "/tmp", timeoutMs: 20000 });
    const seen = new Set(result.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.endsWith(" yes"))
        .map((line) => line.slice(0, -4)));
    for (const p of SANDBOX_BINDS.base) {
        assert.ok(seen.has(p), `${p} is in the base list and is not visible in the sandbox`);
    }
    for (const p of SANDBOX_BINDS.optional) {
        // The optional entries are mounted when the host has them; the sandbox sees what
        // the host has and nothing else.
        let onHost = true;
        try {
            readFileSync(p);
        }
        catch {
            onHost = false;
        }
        if (onHost)
            assert.ok(seen.has(p), `${p} exists on the host and is not visible in the sandbox`);
    }
});
test("neither engine hardcodes a host path the shared list does not name", () => {
    const sources = {
        "mcp/src/lib/sandbox.ts": readFileSync(join(HERE, "..", "src", "lib", "sandbox.ts"), "utf8"),
        "verifier/engine-rs/src/main.rs": readFileSync(join(HERE, "..", "..", "verifier", "engine-rs", "src", "main.rs"), "utf8"),
    };
    const known = new Set([...SANDBOX_BINDS.base, ...SANDBOX_BINDS.optional]);
    for (const [file, text] of Object.entries(sources)) {
        // Read the quoted tokens on the line and take the two that follow a bind token,
        // rather than slicing from the token's index: `indexOf("--ro-bind")` lands on the
        // first `-` inside the quotes, so a slice from there pairs each closing quote with
        // the next opening one and yields commas, not paths. The first version of this
        // test did exactly that and asserted nothing on any line.
        for (const line of text.split("\n")) {
            const tokens = [...line.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
            for (let i = 0; i < tokens.length; i += 1) {
                const token = tokens[i];
                if (token !== "--ro-bind" && token !== "--bind")
                    continue;
                for (const path of [tokens[i + 1], tokens[i + 2]]) {
                    if (path === undefined)
                        continue;
                    // `/` is the bwrap probe binding the whole root to test itself, and a bind of
                    // a non-path token (a variable, a `p`) is not a host path.
                    if (path === "/" || !path.startsWith("/"))
                        continue;
                    assert.ok(known.has(path), `${file} binds ${path}, which the shared bind list does not name`);
                }
            }
        }
    }
    // What this cannot see, stated rather than implied: a host path that never sits on a
    // bind line - a bare `/etc/foo` in a comment, or a path passed to something other
    // than a bind - is not checked here. The Rust engine takes its paths from a parsed
    // array, so the natural place for a person to add one by hand is a line without the
    // token; that case is caught by the mount-side test above only if the path is in the
    // shared file.
});
