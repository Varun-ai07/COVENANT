/**
 * A tool description may not promise work the handler does not do.
 *
 * corven_market's description sold a bidding workflow - "bid — Worker submits a
 * bid with price and proposal", "select — Client selects winning bidder",
 * "WORKFLOW: post → workers bid → select winner" - while both handlers returned
 * formatReadResult({ info: "V5 uses direct task assignment..." }). A caller that
 * follows the description does exactly what the tool then declines to do. The same
 * description advertised a cancel action the handler had no branch for, so the
 * call answered "Unknown action" as if it had succeeded.
 *
 * Two rules, both structural:
 *   A. An action a description lists must not fall through to the handler's
 *      "Unknown action" refusal. (An action handled after the branches, like
 *      corven_ipfs upload or corven_fiat url, is the default path and is fine.)
 *   B. An action whose branch is one bare informational return must be described
 *      as a pointer, with a word this check knows (points at, not on V5, no-op,
 *      read-only, no bidding, does not, instead, placeholder, not available, not
 *      yet). That is the rule that would have caught the bid and select lines.
 *
 * Tools whose handler never looks at `action` are out of scope: they cannot
 * dispatch at all, which is a different defect, and corven_bounty discloses it in
 * its own description.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import ts from "typescript";
const test = (name, fn) => {
    nodeTest(name, async () => {
        await fn();
    });
};
const TOOLS = fileURLToPath(new URL("../src/tools", import.meta.url));
const POINTER_WORDS = [
    "points at",
    "not on v5",
    "no-op",
    "read-only",
    "no bidding",
    "does not",
    "instead",
    "placeholder",
    "not available",
    "not yet",
];
function walk(node, fn) {
    fn(node);
    ts.forEachChild(node, (child) => walk(child, fn));
}
function isActionRef(node) {
    if (ts.isIdentifier(node))
        return node.text === "action";
    return ts.isPropertyAccessExpression(node) && node.name.text === "action";
}
/** The action names an expression compares `action` against, including a || chain. */
function comparedActions(node, out = []) {
    if (ts.isBinaryExpression(node)) {
        const op = node.operatorToken.kind;
        if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.AmpersandAmpersandToken) {
            comparedActions(node.left, out);
            comparedActions(node.right, out);
        }
        else if (ts.isStringLiteral(node.right) && isActionRef(node.left)) {
            out.push(node.right.text);
        }
        else if (ts.isStringLiteral(node.left) && isActionRef(node.right)) {
            out.push(node.left.text);
        }
    }
    return out;
}
function toolsIn(file, text) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
    const tools = [];
    walk(source, (node) => {
        if (!ts.isCallExpression(node))
            return;
        const callee = node.expression;
        if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "registerTool")
            return;
        const nameArg = node.arguments[0];
        if (!nameArg || !ts.isStringLiteral(nameArg))
            return;
        let description = "";
        const config = node.arguments[1];
        if (config && ts.isObjectLiteralExpression(config)) {
            for (const prop of config.properties) {
                if (ts.isPropertyAssignment(prop) && prop.name.getText() === "description") {
                    walk(prop.initializer, (n) => {
                        if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n))
                            description += n.text;
                    });
                }
            }
        }
        const branches = new Map();
        const defaults = new Set();
        const handler = node.arguments[2];
        const handlerText = handler ? handler.getText() : "";
        if (handler) {
            walk(handler, (n) => {
                if (ts.isIfStatement(n)) {
                    for (const action of comparedActions(n.expression))
                        branches.set(action, n.thenStatement.getText());
                }
                if (ts.isCaseClause(n) && ts.isStringLiteral(n.expression)) {
                    branches.set(n.expression.text, n.statements.map((s) => s.getText()).join("\n"));
                }
                if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "default") {
                    const arg = n.arguments[0];
                    if (arg && ts.isStringLiteral(arg))
                        defaults.add(arg.text);
                }
            });
        }
        tools.push({ name: nameArg.text, description, branches, defaults, handlerText });
    });
    return tools;
}
/**
 * The actions a description lists, with the text that describes each.
 *
 * Only lines inside the ACTIONS block count: the same shape ("  events — ...")
 * appears under PARAMS, and a parameter is not an action.
 */
function advertisedActions(description) {
    const out = [];
    let inActions = false;
    for (const line of description.split("\n")) {
        if (/^\s*ACTIONS\b/.test(line)) {
            inActions = true;
            continue;
        }
        if (!inActions)
            continue;
        if (/^\s*[A-Z][A-Z ()]{2,}:/.test(line)) {
            inActions = false;
            continue;
        }
        const match = line.match(/^\s{1,6}([a-z_]+)\s+[—-]\s*(.*)$/);
        if (match)
            out.push([match[1], match[2]]);
    }
    return out;
}
/**
 * Words that make a description honest about a tool that cannot dispatch: if the
 * handler never reads `action`, every action it lists does the same thing, and the
 * description has to say so instead of dressing the list up as a workflow.
 */
// "placeholder" is deliberately not one of these: "some actions may return
// placeholder data" is the hedge this rule exists to replace with a plain
// statement that every action does the same nothing.
const NO_DISPATCH_WORDS = ["not available", "not deployed", "unavailable", "returns the same", "does nothing"];
/**
 * Does this branch only answer with a pointer, touching nothing?
 *
 * The body has to be one return statement and nothing else: an action that
 * mutates the local store and then reports what it did (corven_message's
 * mark_read) is real work with a small payload, not a pointer.
 */
function informational(branch) {
    if (/\bawait\b/.test(branch))
        return false;
    if (!/^\{\s*return formatReadResult\(/.test(branch.trim()))
        return false;
    const returned = /return formatReadResult\(\s*\{([^}]*)\}/.exec(branch);
    if (!returned)
        return false;
    const keys = [...returned[1].matchAll(/([A-Za-z_]+)\s*:/g)].map((m) => m[1]);
    if (keys.length === 0)
        return false;
    return keys.every((key) => ["info", "note", "error", "taskId"].includes(key));
}
function problemsWith(tool) {
    const problems = [];
    // A tool whose handler never reads `action` cannot be judged action by action -
    // but a description that lists several actions for it is claiming a menu that
    // does not exist, so it has to say that every one of them does the same thing.
    //
    // Two limits, noted rather than fixed. "Never reads action" is decided from the
    // source text: a handler that falls through on a generic error instead of the
    // string "Unknown action" is not recognised as non-dispatching, and if it also
    // advertises a menu this rule stays silent about it. And the marker is a word
    // list, so a description that says the same thing in other words still fails -
    // which is the direction to fail in, because the reader then gets a plain
    // statement rather than a hedge.
    if (tool.branches.size === 0) {
        const advertised = advertisedActions(tool.description);
        const saysSo = NO_DISPATCH_WORDS.some((word) => tool.description.toLowerCase().includes(word));
        if (advertised.length >= 2 && !saysSo) {
            problems.push(`${tool.name}: lists ${advertised.length} actions (${advertised.map(([a]) => a).join(", ")}) but the handler never reads action, and the description does not say so`);
        }
        return problems;
    }
    const refusesUnknown = /Unknown action/i.test(tool.handlerText);
    for (const [action, text] of advertisedActions(tool.description)) {
        const branch = tool.branches.get(action);
        if (branch === undefined) {
            if (tool.defaults.has(action) || !refusesUnknown)
                continue;
            problems.push(`${tool.name}: describes "${action}" but the handler has no branch for it, so it falls through to "Unknown action"`);
            continue;
        }
        if (informational(branch) && !POINTER_WORDS.some((word) => text.toLowerCase().includes(word))) {
            problems.push(`${tool.name}: "${action}" only points elsewhere, but the description says "${text.slice(0, 70)}"`);
        }
    }
    return problems;
}
test("both rules can fail: an unimplemented action and a pointer described as work", () => {
    // String.raw keeps the \n escapes literal in this fixture's source, so the
    // description the parser reads has real newlines, as the tool files do.
    const fixture = String.raw `
    server.registerTool("corven_fixture", {
      description:
        "Fixture.\n\n" +
        "ACTIONS:\n" +
        "  post — Create a task for a worker\n" +
        "  bid — Worker submits a bid with price and proposal\n" +
        "  cancel — Cancel an open task\n" +
        "  list — Points at corven_task({ action: 'list' })\n\n",
      inputSchema: {},
    }, async (args) => {
      if (args.action === "post") {
        return formatTxResult(await sdk.createTask());
      }
      if (args.action === "bid") {
        return formatReadResult({ info: "V5 uses direct task assignment." }, "Info");
      }
      if (args.action === "list") {
        return formatReadResult({ note: "Use corven_task list" }, "List");
      }
      return formatReadResult({ error: "Unknown action" }, "Error");
    });
  `;
    const [tool] = toolsIn("fixture.ts", fixture);
    const problems = problemsWith(tool);
    assert.equal(problems.length, 2, problems.join("\n"));
    assert.ok(problems.some((p) => /cancel.*Unknown action/.test(p)), problems.join("\n"));
    assert.ok(problems.some((p) => /bid.*only points elsewhere/.test(p)), problems.join("\n"));
    // "list" is a pointer too, and its text says so, so it is not a problem.
    assert.ok(!problems.some((p) => /list/.test(p)));
});
test("a tool that ignores its action must say its whole menu does the same nothing", () => {
    const fixture = String.raw `
    server.registerTool("corven_fixture3", {
      description:
        "Preview board.\n\n" +
        "ACTIONS:\n" +
        "  post — Post a bounty with a reward\n" +
        "  claim — Submit work to claim it\n\n",
      inputSchema: {},
    }, async (args) => {
      return formatReadResult(BOUNTY_NOT_AVAILABLE, "Not Yet Available");
    });
  `;
    const [tool] = toolsIn("fixture3.ts", fixture);
    const problems = problemsWith(tool);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0], /never reads action/);
    // The same tool with an honest line about it is accepted.
    const honest = fixture.replace("Preview board.", "Preview board. Not available on V5.");
    const [fixed] = toolsIn("fixture3.ts", honest);
    assert.deepEqual(problemsWith(fixed), []);
});
test("a branch that does local work before answering is not treated as a pointer", () => {
    const fixture = String.raw `
    server.registerTool("corven_fixture2", {
      description: "Fixture.\n\nACTIONS:\n  mark_read — Mark a message as read\n\n",
      inputSchema: {},
    }, async (args) => {
      if (args.action === "mark_read") {
        const msg = messages.find((m) => m.id === args.messageId);
        msg.read = true;
        saveStore(messages);
        return formatReadResult({ info: "marked read" }, "Marked");
      }
      return formatReadResult({ error: "Unknown action" }, "Error");
    });
  `;
    const [tool] = toolsIn("fixture2.ts", fixture);
    assert.deepEqual(problemsWith(tool), []);
});
test("no tool description promises an action its handler does not implement, or work it does not do", () => {
    const problems = [];
    let checked = 0;
    for (const file of readdirSync(TOOLS).filter((name) => name.endsWith(".ts"))) {
        const tools = toolsIn(join(TOOLS, file), readFileSync(join(TOOLS, file), "utf8"));
        for (const tool of tools) {
            if (tool.branches.size > 0)
                checked += 1;
            problems.push(...problemsWith(tool).map((p) => `${relative(TOOLS, file)} ${p}`));
        }
    }
    assert.ok(checked >= 15, `only ${checked} tools dispatch on action; the parser may have stopped working`);
    assert.deepEqual(problems, [], problems.join("\n"));
});
