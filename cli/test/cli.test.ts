/**
 * End-to-end CLI tests: the built binary is spawned exactly as a user runs it,
 * so argument parsing and process exit codes are the real ones.
 *
 * Nothing here talks to the network: every case either fails argument
 * validation or reports a missing key before any RPC call is made.
 */
import { describe, it, expect } from "vitest";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const here = dirname(fileURLToPath(import.meta.url));
const cliRoot = resolve(here, "..");
const entry = resolve(cliRoot, "dist", "index.js");
const pkg = JSON.parse(readFileSync(resolve(cliRoot, "package.json"), "utf8")) as { version: string };

const baseEnv = { ...process.env, PRIVATE_KEY: "", AI_API_KEY: "" };
delete baseEnv.PRIVATE_KEY;
delete baseEnv.AI_API_KEY;

async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [entry, ...args], {
      env: baseEnv,
      timeout: 20_000,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
  }
}

describe("covenant CLI", () => {
  it("reports the version from package.json", async () => {
    const { code, stdout } = await run(["--version"]);
    expect(code).toBe(0);
    expect(stdout.trim()).toBe(pkg.version);
  });

  it("prints help with the command groups when run bare", async () => {
    const { code, stdout } = await run([]);
    expect(code).toBe(0);
    for (const group of ["agent", "task", "market", "protocol", "status"]) {
      expect(stdout).toContain(group);
    }
  });

  it("lists the same groups from the help command", async () => {
    const { code, stdout } = await run(["help"]);
    expect(code).toBe(0);
    expect(stdout).toContain("settlement");
    expect(stdout).toContain("attestation");
  });

  it("exits non-zero on an unknown command", async () => {
    const { code, stderr } = await run(["definitely-not-a-command"]);
    expect(code).toBe(1);
    expect(stderr.toLowerCase()).toMatch(/error:/);
  });

  it("exits non-zero when a required argument is missing", async () => {
    const { code, stderr } = await run(["task", "get"]);
    expect(code).toBe(1);
    expect(stderr.toLowerCase()).toContain("missing required argument");
  });

  it("rejects a non-numeric task id before touching the network", async () => {
    const { code, stdout, stderr } = await run(["task", "get", "not-a-number"]);
    expect(code).toBe(1);
    expect(stdout + stderr).toContain("Task ID must be a non-negative integer");
  });

  it("rejects an invalid agent address before touching the network", async () => {
    const { code, stdout, stderr } = await run(["agent", "get", "0xnothex"]);
    expect(code).toBe(1);
    expect(stdout + stderr).toContain("Invalid Ethereum address");
  });

  it("refuses to start the AI assistant without an API key", async () => {
    const { code, stdout } = await run(["ai", "how many agents are registered?"]);
    expect(code).toBe(1);
    expect(stdout).toContain("No AI API key configured");
  });

  it("rejects an unknown AI provider", async () => {
    const { code, stdout, stderr } = await run(["ai", "--provider", "nope", "--api-key", "test", "hi"]);
    expect(code).toBe(1);
    expect(stdout + stderr).toContain("Unknown provider");
  });
});
