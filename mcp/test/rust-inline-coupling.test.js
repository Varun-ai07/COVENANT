/**
 * An inline Rust test module is coupled to its own file only when its assertions
 * name something that file defines.
 *
 * Rust keeps unit tests inside the file they test, so the sibling-file rule can never
 * be satisfied by the idiomatic shape - and the first draft of this fix, which
 * counted the module's existence, would have made the clause a formality: a module of
 * `assert_eq!(1, 1)` proves nothing about the code above it.
 */
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scoreRepository } from "../src/lib/verify.js";
const test = (name, fn) => nodeTest(name, async () => { await fn(); });
function crate(body) {
    const dir = mkdtempSync(join(tmpdir(), "covenant-rust-coupling-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "Cargo.toml"), '[package]\nname = "d"\nversion = "0.1.0"\nedition = "2021"\n');
    writeFileSync(join(dir, "src", "lib.rs"), body);
    return dir;
}
const coupledBody = [
    "pub fn add(a: i32, b: i32) -> i32 { a + b }",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    use super::*;",
    "    #[test]",
    "    fn adds() { assert_eq!(add(2, 3), 5); }",
    "}",
    "",
].join("\n");
const literalBody = [
    "pub fn add(a: i32, b: i32) -> i32 { a + b }",
    "",
    "#[cfg(test)]",
    "mod tests {",
    "    #[test]",
    "    fn adds() { assert_eq!(1, 1); }",
    "}",
    "",
].join("\n");
test("an inline module that asserts on its own item is coupled", async () => {
    const dir = crate(coupledBody);
    try {
        const result = await scoreRepository(dir, { repoUrl: "case:coupling", install: false });
        const gate = result.gates.find((g) => g.id === "test_substance");
        assert.match(String(gate?.detail), /1 touch the repo's own code/, `coupled: ${gate?.detail}`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
test("an inline module that asserts on literals is not coupled", async () => {
    const dir = crate(literalBody);
    try {
        const result = await scoreRepository(dir, { repoUrl: "case:coupling", install: false });
        const gate = result.gates.find((g) => g.id === "test_substance");
        assert.match(String(gate?.detail), /0 touch the repo's own code/, `not coupled: ${gate?.detail}`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
