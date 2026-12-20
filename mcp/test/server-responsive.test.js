/**
 * The server answers while a verification is running.
 *
 * The engine used to run every sandboxed step with spawnSync, which holds the
 * event loop for the whole step. A real repository takes minutes, so a client
 * polling task state during a verification got nothing at all - a server that
 * looks hung. This test drives the real MCP server over an in-memory transport:
 * one tool call starts a verification, and a second tool call is served and
 * returns while that verification is still running.
 *
 * The measurement is unchanged from the hand-run version: the help call is timed
 * on its own, and it is only meaningful because the verification it overlaps is
 * still in flight when the help call returns. node:test runs the checks in a file
 * one at a time, so nothing else in this process competes with either call; other
 * files run in their own processes.
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerVerifyTools } from "../src/tools/corven-verify.js";
import { registerCovenantHelpTools } from "../src/tools/covenant-help.js";
/** A small but real tree: the verification has to do actual work to overlap. */
function makeTree() {
    const dir = mkdtempSync(join(tmpdir(), "covenant-responsive-"));
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "test"), { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({
        name: "case",
        version: "1.0.0",
        private: true,
        type: "module",
        scripts: { build: "node --check src/index.js", test: "node --test" },
    }, null, 2));
    writeFileSync(join(dir, "src", "index.js"), "export const add = (a, b) => a + b;\nexport const mul = (a, b) => a * b;\n");
    writeFileSync(join(dir, "test", "index.test.js"), 'import test from "node:test";\nimport assert from "node:assert/strict";\nimport { add, mul } from "../src/index.js";\n' +
        'test("adds", () => { assert.equal(add(1, 2), 3); });\ntest("multiplies", () => { assert.equal(mul(2, 3), 6); });\n');
    return dir;
}
const open = [];
async function connect() {
    const server = new McpServer({ name: "covenant-test", version: "0.0.0" });
    registerVerifyTools(server);
    registerCovenantHelpTools(server);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.0" }, { capabilities: {} });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    open.push(client, server);
    return client;
}
test("another tool call is served while a verification runs", async () => {
    const dir = makeTree();
    const client = await connect();
    try {
        const started = Date.now();
        const verification = client.callTool({
            name: "corven_verify",
            arguments: { action: "deep", target: dir, depth: "quick" },
        });
        // Give the verification a moment to be genuinely in flight.
        await new Promise((r) => setTimeout(r, 150));
        const helpStart = Date.now();
        const help = await client.callTool({ name: "corven_help", arguments: {} });
        const helpMs = Date.now() - helpStart;
        assert.ok(help && Array.isArray(help.content), "the help call returned a result");
        assert.ok(helpMs < 1500, `the help call waited ${helpMs}ms behind the verification`);
        const verificationResult = await verification;
        const totalMs = Date.now() - started;
        assert.ok(verificationResult, "the verification finished");
        assert.ok(totalMs > helpMs, `verification ${totalMs}ms should outlast the help call ${helpMs}ms`);
        console.log(`       help served in ${helpMs}ms while the verification took ${totalMs}ms`);
    }
    finally {
        rmSync(dir, { recursive: true, force: true });
        // The server and client keep handles open; without this the test process
        // never exits and the runner waits for a timeout that proves nothing.
        for (const c of open)
            await c.close().catch(() => { });
        open.length = 0;
    }
});
