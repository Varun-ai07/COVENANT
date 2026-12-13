/**
 * Sandbox for running worker-supplied code.
 *
 * The auto-verifier holds the key that releases escrow, and it used to run
 * `npm run build` and `npm test` directly in its own process: a malicious
 * deliverable could read the key out of the environment or from
 * ~/.covenant/config.json and drain every task the verifier is the client of.
 *
 * Everything a worker controls now runs through runIsolated():
 *   - bubblewrap (bwrap) when available: separate user/mount/network/PID
 *     namespaces, an empty environment, no /home, read-only system dirs, and a
 *     writable mount only for the cloned repo and a throwaway HOME.
 *   - otherwise a plain child process with an empty environment (no inherited
 *     secrets), a throwaway HOME, and a hard wall-clock kill.
 *
 * Neither path substitutes for running the verifier on a host that holds no key.
 */
import { spawnSync } from "child_process";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export interface SandboxResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** true when the command ran under bubblewrap with a separate network namespace */
  networkIsolated: boolean;
  /** true when the command ran under bubblewrap at all */
  namespaced: boolean;
}

let bwrapProbe: boolean | null = null;

/** Is bubblewrap usable here? Probed once, then cached. */
export function sandboxAvailable(): boolean {
  if (bwrapProbe !== null) return bwrapProbe;
  try {
    const probe = spawnSync(
      "bwrap",
      ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true"],
      { timeout: 5000, stdio: "pipe" }
    );
    bwrapProbe = probe.status === 0;
  } catch {
    bwrapProbe = false;
  }
  return bwrapProbe;
}

/** A PATH that exists on a normal Linux box, never inherited from the parent. */
const SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

export function runIsolated(
  command: string,
  args: string[],
  options: { cwd: string; timeoutMs: number }
): SandboxResult {
  const { cwd, timeoutMs } = options;
  const home = mkdtempSync(join(tmpdir(), "covenant-sandbox-home-"));

  // Built from scratch. Nothing from process.env is copied, so PRIVATE_KEY,
  // PINATA_*, API keys and friends cannot reach the child.
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: SANDBOX_PATH,
    HOME: home,
    npm_config_cache: join(home, ".npm"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    CI: "true",
    NODE_ENV: "test",
  };

  const namespaced = sandboxAvailable();
  let result: SandboxResult;

  try {
    if (namespaced) {
      const bwrapArgs = [
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        "--ro-bind", "/usr", "/usr",
        "--ro-bind", "/bin", "/bin",
        "--ro-bind", "/sbin", "/sbin",
        "--ro-bind", "/lib", "/lib",
        ...(existsSync("/lib64") ? ["--ro-bind", "/lib64", "/lib64"] : []),
        ...(existsSync("/usr/local") ? ["--ro-bind", "/usr/local", "/usr/local"] : []),
        ...(existsSync("/etc/ssl") ? ["--ro-bind", "/etc/ssl", "/etc/ssl"] : []),
        ...(existsSync("/etc/passwd") ? ["--ro-bind", "/etc/passwd", "/etc/passwd"] : []),
        // Name resolution: without /etc/hosts a runner that resolves `localhost`
        // (vitest starts a Vite server) fails with EAI_AGAIN and a working suite
        // looks broken. The file is bound read-only; the network namespace is
        // still unshared, so nothing can reach a real host through it.
        ...(existsSync("/etc/hosts") ? ["--ro-bind", "/etc/hosts", "/etc/hosts"] : []),
        "--dev", "/dev",
        "--proc", "/proc",
        "--tmpfs", "/tmp",
        "--bind", cwd, cwd,
        "--bind", home, home,
        "--chdir", cwd,
        ...Object.entries(cleanEnv).flatMap(([k, v]) => ["--setenv", k, String(v)]),
        "--",
        command,
        ...args,
      ];
      const proc = spawnSync("bwrap", bwrapArgs, {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        stdio: "pipe",
        maxBuffer: 16 * 1024 * 1024,
        env: { PATH: SANDBOX_PATH },
      });
      result = toResult(proc, true, true);
    } else {
      const proc = spawnSync(command, args, {
        cwd,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        stdio: "pipe",
        maxBuffer: 16 * 1024 * 1024,
        env: cleanEnv,
      });
      result = toResult(proc, false, false);
    }
  } finally {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {}
  }

  return result;
}

function toResult(proc: ReturnType<typeof spawnSync>, namespaced: boolean, networkIsolated: boolean): SandboxResult {
  const stdout = proc.stdout ? proc.stdout.toString() : "";
  const stderr = proc.stderr ? proc.stderr.toString() : "";
  const timedOut =
    !!(proc.error && (proc.error as NodeJS.ErrnoException).code === "ETIMEDOUT") || proc.signal === "SIGKILL";
  return {
    ok: proc.status === 0,
    stdout,
    stderr,
    exitCode: proc.status,
    timedOut,
    networkIsolated,
    namespaced,
  };
}

/** Extract a test pass count from common runner output. Returns 0 if none. */
export function parsePassCount(output: string): number {
  const patterns = [
    /(\d+)\s+passing/i, // mocha
    /Tests:\s+(\d+)\s+passed/i, // jest
    /(\d+)\s+passed\b/i, // vitest, pytest
    /(\d+)\s+test\(s\)\s+passed/i,
    /(\d+)\s+tests?\s+passed/i,
  ];
  let best = 0;
  for (const re of patterns) {
    const m = output.match(re);
    if (m) best = Math.max(best, parseInt(m[1], 10) || 0);
  }
  return best;
}
