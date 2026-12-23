/**
 * No refusal, fix or next-step string may name a tool that does not exist.
 *
 * The tool layer spent the morning telling callers to do things the system could
 * not do: a completed task was told to submit again, a Failed task to reclaim an
 * escrow that had already been refunded, and - the widest case - refusals that
 * pointed at tool names from before the domain tools were consolidated. A caller
 * that follows "Call corven_get_client_tasks" gets "tool not found", and the money
 * the refusal was about stays where it was.
 *
 * This check is deliberately structural rather than a list of strings: it reads
 * every source file, takes only text a caller can read (string literals and the
 * keys of returned objects, so a comment that records what an old tool was called
 * does not fail), extracts every corven_* name, and compares them with the tools
 * the server actually registers. The registry comes from createServer(), the same
 * object countRegisteredTools reads, so the two cannot drift.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import ts from "typescript";
import { createServer } from "../src/server.js";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
const SRC = fileURLToPath(new URL("../src", import.meta.url));
const TOOL_NAME = /\bcorven_[a-z0-9_]+/g;
function sourceFiles(dir) {
    const out = [];
    for (const entry of readdirSync(dir)) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory())
            out.push(...sourceFiles(path));
        else if (entry.endsWith(".ts"))
            out.push(path);
    }
    return out;
}
/** Text a caller can read: string literals, template pieces, and object keys. */
function callerVisibleText(source, fileName) {
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const out = [];
    const visit = (node) => {
        if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
            out.push(node.text);
        }
        else if (ts.isTemplateExpression(node)) {
            out.push(node.head.text);
            for (const span of node.templateSpans)
                out.push(span.literal.text);
        }
        else if (ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name))) {
            // An object key is text a caller reads when the object is returned: the help
            // guide's tool reference is a map whose keys are the tool names.
            out.push(node.name.text);
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return out;
}
/** The corven_* names a source file mentions in text a caller can read. */
function toolNamesIn(source, fileName) {
    const names = new Set();
    for (const text of callerVisibleText(source, fileName)) {
        for (const match of text.matchAll(TOOL_NAME))
            names.add(match[0]);
    }
    return [...names];
}
function registeredTools() {
    const server = createServer();
    const registry = server._registeredTools;
    assert.ok(registry, "the MCP server must expose its registry; countRegisteredTools depends on it too");
    return new Set(Object.keys(registry));
}
test("the scanner reports a name that is not registered and ignores one that is only in a comment", () => {
    // The check has to be able to fail, and it has to distinguish a caller-facing
    // name from a note about history.
    const fixture = [
        "/** Replaces corven_ghost_tool, which is gone. */",
        "// and corven_also_gone in a line comment",
        'export const fix = "Call corven_get_worker_tasks or corven_task({ action: \'list\' }).";',
        'export const guide = { corven_market: "post | bid", corven_ghost_key: "gone" };',
        'export const tmpl = `then corven_verify_task({ action: \'deep\' })`;',
    ].join("\n");
    const found = toolNamesIn(fixture, "fixture.ts");
    assert.deepEqual(found.sort(), [
        "corven_get_worker_tasks",
        "corven_ghost_key",
        "corven_market",
        "corven_task",
        "corven_verify_task",
    ]);
    // The comment-only names are not in the result at all.
    assert.ok(!found.includes("corven_ghost_tool"));
    assert.ok(!found.includes("corven_also_gone"));
});
test("every corven_* name in caller-facing text is a registered tool", () => {
    const registered = registeredTools();
    assert.ok(registered.size >= 30, `expected the server to register its tools, got ${registered.size}`);
    const offenders = [];
    for (const file of sourceFiles(SRC)) {
        const names = toolNamesIn(readFileSync(file, "utf8"), file);
        for (const name of names) {
            if (!registered.has(name))
                offenders.push(`${relative(SRC, file)}: ${name}`);
        }
    }
    assert.deepEqual(offenders, [], `these strings name tools that are not registered:\n${offenders.join("\n")}`);
});
test("the scan is not silently empty: it finds most registered tools in the source", () => {
    // Without this, a broken extractor would make the check above pass by finding
    // nothing at all.
    const registered = registeredTools();
    const seen = new Set();
    for (const file of sourceFiles(SRC)) {
        for (const name of toolNamesIn(readFileSync(file, "utf8"), file)) {
            if (registered.has(name))
                seen.add(name);
        }
    }
    assert.ok(seen.size >= 25, `only ${seen.size} registered tools were found in the source`);
});
test("the help guide lists every registered tool and claims the right number", () => {
    const registered = registeredTools();
    const guide = readFileSync(join(SRC, "tools", "covenant-help.ts"), "utf8");
    const listed = new Set(toolNamesIn(guide, "covenant-help.ts"));
    const missing = [...registered].filter((name) => !listed.has(name));
    assert.deepEqual(missing, [], `the guide does not mention: ${missing.join(", ")}`);
    // "Complete guide to the 34 COVENANT tools" has to say 34.
    const literals = callerVisibleText(guide, "covenant-help.ts").join("\n");
    const counts = [...literals.matchAll(/(\d+)\s+(?:COVENANT\s+)?tools/gi)].map((m) => Number(m[1]));
    assert.ok(counts.length > 0, "the guide should state how many tools it covers");
    for (const count of counts) {
        assert.equal(count, registered.size, `the guide claims ${count} tools; the server registers ${registered.size}`);
    }
});
