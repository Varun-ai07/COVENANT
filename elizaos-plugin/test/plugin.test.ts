import { describe, it, expect } from "vitest";
import covenantPlugin from "../src/index.js";

interface Action {
  name: string;
  description: string;
  handler: (runtime: { getSetting: (key: string) => unknown }) => Promise<{ text: string }>;
  validate: () => Promise<boolean>;
  examples: unknown[];
}

const actions = covenantPlugin.actions as unknown as Action[];
const byName = new Map(actions.map((a) => [a.name, a]));

describe("covenant plugin shape", () => {
  it("registers the five covenant actions", () => {
    expect(covenantPlugin.name).toBe("covenant");
    expect(actions.map((a) => a.name)).toEqual([
      "register_agent",
      "create_task",
      "find_workers",
      "submit_work",
      "verify_task",
    ]);
  });

  it("gives every action a description and an example list", () => {
    for (const action of actions) {
      expect(action.description, action.name).toBeTruthy();
      expect(Array.isArray(action.examples), action.name).toBe(true);
      expect(typeof action.handler, action.name).toBe("function");
    }
  });

  it("accepts every action when asked to validate", async () => {
    for (const action of actions) {
      await expect(action.validate()).resolves.toBe(true);
    }
  });
});

describe("write actions refuse to run without a key", () => {
  const noKey = { getSetting: () => undefined };

  it("tells the user what to set before registering", async () => {
    const result = await byName.get("register_agent")!.handler(noKey);
    expect(result.text).toBe("Set COVENANT_PRIVATE_KEY to register.");
  });

  it("tells the user what to set before creating a task", async () => {
    const result = await byName.get("create_task")!.handler(noKey);
    expect(result.text).toBe("Set COVENANT_PRIVATE_KEY to create tasks.");
  });

  it("reports a bad key as a failure instead of throwing", async () => {
    const badKey = { getSetting: () => "not-a-private-key" };
    const result = await byName.get("register_agent")!.handler(badKey);
    expect(result.text.startsWith("Registration failed:")).toBe(true);
  });

  it("reports a bad key on task creation as a failure instead of throwing", async () => {
    const badKey = { getSetting: () => "not-a-private-key" };
    const result = await byName.get("create_task")!.handler(badKey);
    expect(result.text.startsWith("Task creation failed:")).toBe(true);
  });
});

describe("read-only actions", () => {
  it("points at the MCP server for the actions it does not implement", async () => {
    const submit = await byName.get("submit_work")!.handler({ getSetting: () => undefined });
    const verify = await byName.get("verify_task")!.handler({ getSetting: () => undefined });
    expect(submit.text).toContain("covenant-mcp");
    expect(verify.text).toContain("covenant-mcp");
  });
});
