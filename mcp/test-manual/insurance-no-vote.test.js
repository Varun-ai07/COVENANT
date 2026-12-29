/**
 * corven_insurance must not offer a step that exists nowhere.
 *
 * The tool advertised a `vote` action against InsurancePool.voteOnClaim, which
 * the contracts branch removes: the pool pays an approved claim and member voting
 * is not part of that path. An agent that followed the tool's own workflow would
 * have built a call that reverts, after telling its user it had voted.
 *
 * The claim confirmation is also held to the cumulative view: the cap applies to
 * a member's claims together, so the confirmation has to show what they have
 * already been paid rather than only this claim.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import { registerInsuranceTools } from "../src/tools/corven-insurance.js";

const test = (name, fn) =>
  nodeTest(name, async () => {
    await fn();
  });

const HERE = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(HERE, "..", "src", "tools", "corven-insurance.ts"), "utf8");

const handlers = {};
const stub = { registerTool: (name, cfg, fn) => { handlers[name] = { cfg, fn }; } };
registerInsuranceTools(stub);

const actions = () => {
  const schema = handlers.corven_insurance.cfg.inputSchema.action;
  return schema?.options ?? schema?._def?.values ?? [];
};

test("the tool offers no vote action", () => {
  const list = actions();
  assert.ok(list.length > 0, "the action enum must be readable");
  assert.ok(!list.includes("vote"), `actions must not include vote, got: ${list.join(", ")}`);
});

test("calling vote is refused rather than encoded", async () => {
  const out = await handlers.corven_insurance.fn({ action: "vote", claimId: 1, inFavor: true, confirm: true });
  const text = (out?.content ?? []).map((c) => c.text).join("\n").toLowerCase();
  assert.match(text, /unknown action/, "an unknown action must be answered as such");
});

test("no client code still reaches voteOnClaim", () => {
  assert.ok(!source.includes("voteOnClaim"), "corven-insurance must not name voteOnClaim");
  const cli = readFileSync(join(HERE, "..", "..", "cli", "src", "commands", "insurance.ts"), "utf8");
  assert.ok(!cli.includes("voteOnClaim"), "the cli must not name voteOnClaim");
  assert.ok(!/\.command\("vote /.test(cli), "the cli must not register a vote command");
});

test("the claim confirmation shows the cumulative draw, not only this claim", () => {
  const claim = source.slice(source.indexOf('if (action === "claim")'), source.indexOf('if (action === "get")'));
  assert.ok(claim.includes("yourCumulativeClaims"), "the confirmation must report the member's cumulative claims");
  assert.ok(claim.includes("totalClaimsReceived"), "it must read the number the cap is applied to");
  assert.ok(/cap/i.test(claim), "it must say the cap is on the member's claims together");
  assert.ok(claim.includes("CLAIM_COVERAGE_PERCENT"), "the covered share must come from the contract, not a hardcoded 50%");
});
