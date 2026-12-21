/**
 * No tool may offer an action the chain cannot perform, and no tool may present
 * a local index as if it were the on-chain world.
 *
 * corven_task advertised submit_milestone and verify_milestone, which sent the
 * V1 escrow's submitMilestone / verifyMilestone at the V5 escrow address - the V5
 * escrow has no milestones at all, so every one of them reverted. Discovery is
 * the second half: V5 CovenantIdentity cannot enumerate agents, so corven_agent's
 * list and find read a local index, and an empty answer there means "this client
 * has seen none", not "nobody is registered".
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import { registerTaskTools } from "../src/tools/corven-task.js";
import { registerAgentTools } from "../src/tools/corven-agent.js";

const test = (name, fn) =>
  nodeTest(name, async () => {
    await fn();
  });

const HERE = dirname(fileURLToPath(import.meta.url));
const read = (rel) => readFileSync(join(HERE, "..", "src", rel), "utf8");
const taskSource = read("tools/corven-task.ts");
const agentSource = read("tools/corven-agent.ts");

const tools = {};
const stub = { registerTool: (name, cfg, fn) => { tools[name] = { cfg, fn }; } };
registerTaskTools(stub);
registerAgentTools(stub);

const text = (r) => (r?.content ?? []).map((c) => c.text).join("\n");

test("milestone actions refuse instead of encoding a call the chain rejects", async () => {
  for (const action of ["submit_milestone", "verify_milestone"]) {
    const out = await tools.corven_task.fn({ action, taskId: 1, milestoneIndex: 0, confirm: true });
    const body = text(out);
    assert.match(body, /no milestones/i, `${action} must say V5 has no milestones`);
    assert.match(body, /corven_task/, `${action} must point at what to use instead`);
  }
});

test("no milestone call is encoded anywhere in the task tool", () => {
  assert.ok(!/functionName:\s*"submitMilestone"/.test(taskSource), "submitMilestone must not be encoded");
  assert.ok(!/functionName:\s*"verifyMilestone"/.test(taskSource), "verifyMilestone must not be encoded");
  assert.ok(!/loadAbi\("TaskEscrow"\)/.test(taskSource), "the V1 TaskEscrow ABI must not be used for milestones");
});

test("the task tool's own description does not advertise the milestone actions", () => {
  const description = tools.corven_task.cfg.description;
  assert.match(description, /NOT AVAILABLE: V5 has no milestones/i, "the description must say they are unavailable");
  assert.ok(!/submit_milestone — Legacy milestone submission/.test(description), "the old advert must be gone");
});

test("task list says it reads the chain and that the scan is bounded", () => {
  const description = tools.corven_task.cfg.description;
  assert.match(description, /read from the chain \(no local index\)/i, "list must say it reads the chain");
  assert.match(description, /stops after 200 ids/i, "list must state the bound");
  assert.match(taskSource, /does not mean no matching task exists/, "the result must carry the same caveat");
});

test("agent discovery says it is a local index, not the on-chain registry", async () => {
  const out = await tools.corven_agent.fn({ action: "list", limit: 5 });
  const body = text(out);
  assert.match(body, /local index/i, "list must label its source");
  assert.match(body, /this client has seen/i, "list must say what the index contains");
  assert.match(body, /does not mean no agent is registered/i, "an empty list must not read as an empty world");
  assert.match(text(out), /Seen By This Client/i, "the title must not read as a registry");
});

test("the agent tool's description warns that discovery is local", () => {
  const description = tools.corven_agent.cfg.description;
  assert.match(description, /DISCOVERY IS LOCAL/i);
  assert.match(description, /has seen none, NOT that/i);
});

test("no advice points at the removed corven_find_workers tool", () => {
  const formatSource = read("lib/formatResponse.ts");
  assert.ok(!/Call corven_find_workers/.test(formatSource), "advice must not tell a caller to call a tool that does not exist");
  assert.match(agentSource, /DISCOVERY IS LOCAL/);
});
