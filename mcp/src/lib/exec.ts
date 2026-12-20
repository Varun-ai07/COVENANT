/**
 * A subprocess the event loop can wait on.
 *
 * spawnSync and execFileSync hold the whole process for the length of the
 * command. On the verification path that is minutes, and while it runs the MCP
 * server serves nothing. These helpers keep the same capture semantics - exit
 * status, stdout, stderr, a timeout that kills - without blocking.
 */
import { spawn } from "child_process";

export interface ExecResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export function runCommand(
  cmd: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; input?: string } = {}
): Promise<ExecResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.env ? { env: options.env } : {}),
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = options.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }, options.timeoutMs)
      : null;
    child.stdout?.on("data", (c: Buffer) => { stdout += c.toString(); });
    child.stderr?.on("data", (c: Buffer) => { stderr += c.toString(); });
    if (options.input !== undefined) child.stdin?.end(options.input);
    child.on("close", (status) => {
      if (timer) clearTimeout(timer);
      resolve({ status, stdout, stderr, timedOut });
    });
  });
}

/** The same, for a command whose stdout is the answer: trimmed, or null on failure. */
export async function runForOutput(
  cmd: string,
  args: string[],
  options: { cwd?: string; timeoutMs?: number } = {}
): Promise<string | null> {
  const r = await runCommand(cmd, args, options);
  return r.status === 0 ? r.stdout.trim() : null;
}
