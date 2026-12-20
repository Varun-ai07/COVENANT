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
import { spawn, spawnSync } from "child_process";
import { existsSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

export interface SandboxResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  /** true when the command printed more than the 16MB pipe limit and was killed */
  outputLimit: boolean;
  /** true when the command ran under bubblewrap with a separate network namespace */
  networkIsolated: boolean;
  /** true when the command ran under bubblewrap at all */
  namespaced: boolean;
  /** what the child wrote to the evidence pipe (fd 3), when one was opened */
  evidence?: string;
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

/**
 * The install namespace: bubblewrap, the same read-only system binds and the
 * same empty environment as runIsolated, but with the network left reachable
 * (dependency resolution needs it) and the host's home, keys and /var/tmp still
 * out of reach. A package's build backend runs here, not on the host.
 */
export function runIsolatedWithNetwork(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    extraBinds?: string[];
    extraRoBinds?: string[];
    /** Extra environment for the child, on top of the clean base. */
    env?: Record<string, string>;
  }
): SandboxResult {
  if (!sandboxAvailable()) {
    return {
      ok: false,
      stdout: "",
      stderr: "bubblewrap is not available, so the install cannot be sandboxed",
      exitCode: null,
      timedOut: false,
      outputLimit: false,
      networkIsolated: false,
      namespaced: false,
    };
  }
  const { cwd, timeoutMs } = options;
  const home = mkdtempSync(join(tmpdir(), "covenant-install-home-"));
  try {
    const bwrapArgs = [
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--unshare-user",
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
      // Toolchains reach their compilers through /etc/alternatives (cc -> gcc-12).
      // Without it the symlink dangles inside the namespace and rustc reports
      // "linker `cc` not found" on a host that has a working compiler.
      ...(existsSync("/etc/alternatives") ? ["--ro-bind", "/etc/alternatives", "/etc/alternatives"] : []),
      ...(existsSync("/etc/hosts") ? ["--ro-bind", "/etc/hosts", "/etc/hosts"] : []),
      ...(existsSync("/etc/resolv.conf") ? ["--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf"] : []),
      "--dev", "/dev",
      "--proc", "/proc",
      "--tmpfs", "/tmp",
      "--bind", cwd, cwd,
      "--bind", home, home,
      ...(options.extraBinds ?? []).flatMap((p) => ["--bind", p, p]),
      // Read-only: a directory the deliverable's code can write to is a directory
      // it can replace the next task's runner with. Only the report directory
      // outside the tree is writable.
      ...(options.extraRoBinds ?? []).flatMap((p) => ["--ro-bind", p, p]),
      "--chdir", cwd,
      "--setenv", "PATH", SANDBOX_PATH,
      "--setenv", "HOME", home,
      "--setenv", "PIP_DISABLE_PIP_VERSION_CHECK", "1",
      "--setenv", "PIP_NO_INPUT", "1",
      "--setenv", "PYTHONDONTWRITEBYTECODE", "1",
      "--setenv", "GIT_TERMINAL_PROMPT", "0",
      "--setenv", "GIT_ASKPASS", "echo",
      "--setenv", "npm_config_cache", join(home, ".npm"),
      "--setenv", "npm_config_update_notifier", "false",
      "--setenv", "npm_config_fund", "false",
      "--setenv", "npm_config_audit", "false",
      "--setenv", "CI", "true",
      ...Object.entries(options.env ?? {}).flatMap(([k, v]) => ["--setenv", k, String(v)]),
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
    return toResult(proc, true, false);
  } finally {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {}
  }
}

/** A PATH that exists on a normal Linux box, never inherited from the parent. */
const SANDBOX_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";

/**
 * The same sandboxed step, without blocking the event loop.
 *
 * runIsolated uses spawnSync, which holds the whole process for the length of the
 * sandboxed command. A real repository takes minutes, so while a verification runs
 * the MCP server serves nothing at all: a client polling task state sees a server
 * that looks hung. This variant spawns asynchronously with the same arguments, the
 * same fd-3 evidence pipe and the same exit-status semantics, so callers that can
 * await get the identical result without freezing everything else.
 */
export async function runIsolatedAsync(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    extraBinds?: string[];
    extraRoBinds?: string[];
    evidence?: boolean;
    env?: Record<string, string>;
  }
): Promise<SandboxResult> {
  const { cwd, timeoutMs } = options;
  const home = mkdtempSync(join(tmpdir(), "covenant-sandbox-home-"));
  const cleanEnv: NodeJS.ProcessEnv = {
    PATH: SANDBOX_PATH,
    HOME: home,
    npm_config_cache: join(home, ".npm"),
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
    CI: "true",
    NODE_ENV: "test",
    ...(options.env ?? {}),
  };
  const namespaced = sandboxAvailable();

  try {
    const stdio: ("ignore" | "pipe")[] = options.evidence ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"];
    const child = namespaced
      ? spawn("bwrap", bwrapArguments(command, args, options, cwd, home, cleanEnv), { stdio, env: { PATH: SANDBOX_PATH } })
      : spawn(command, args, { cwd, stdio, env: cleanEnv });

    let stdout = "";
    let stderr = "";
    let evidence = "";
    let outputLimit = false;
    const LIMIT = 16 * 1024 * 1024;
    const collect = (chunk: Buffer, into: "out" | "err" | "ev") => {
      if (into === "out") stdout += chunk.toString();
      else if (into === "err") stderr += chunk.toString();
      else evidence += chunk.toString();
      if (stdout.length + stderr.length + evidence.length > LIMIT) {
        outputLimit = true;
        child.kill("SIGKILL");
      }
    };
    child.stdout?.on("data", (c: Buffer) => collect(c, "out"));
    child.stderr?.on("data", (c: Buffer) => collect(c, "err"));
    if (options.evidence) child.stdio[3]?.on("data", (c: Buffer) => collect(c as Buffer, "ev"));

    const timedOut = await new Promise<boolean>((resolve) => {
      let fired = false;
      const timer = setTimeout(() => {
        fired = true;
        // The group, not just the child: a runner that forks leaves its children
        // behind, and --new-session makes the child a group leader, so this reaches
        // all of them.
        try {
          if (namespaced) process.kill(-child.pid!, "SIGKILL");
          else child.kill("SIGKILL");
        } catch {
          child.kill("SIGKILL");
        }
      }, timeoutMs);
      child.on("close", () => {
        clearTimeout(timer);
        resolve(fired);
      });
    });

    return {
      ok: !timedOut && !outputLimit && child.exitCode === 0,
      exitCode: child.exitCode,
      stdout,
      stderr,
      evidence: options.evidence ? evidence : undefined,
      timedOut,
      outputLimit,
      namespaced,
    } as SandboxResult;
  } finally {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {}
  }
}

/** The bwrap argv for one sandboxed step, shared by the sync and async paths. */
function bwrapArguments(
  command: string,
  args: string[],
  options: { cwd: string; extraBinds?: string[]; extraRoBinds?: string[]; env?: Record<string, string> },
  cwd: string,
  home: string,
  cleanEnv: NodeJS.ProcessEnv
): string[] {
  return [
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
    ...(existsSync("/etc/alternatives") ? ["--ro-bind", "/etc/alternatives", "/etc/alternatives"] : []),
    ...(existsSync("/etc/hosts") ? ["--ro-bind", "/etc/hosts", "/etc/hosts"] : []),
    ...(existsSync("/etc/resolv.conf") ? ["--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf"] : []),
    "--dev", "/dev",
    "--proc", "/proc",
    "--tmpfs", "/tmp",
    "--bind", cwd, cwd,
    "--bind", home, home,
    ...(options.extraBinds ?? []).flatMap((p) => ["--bind", p, p]),
    ...(options.extraRoBinds ?? []).flatMap((p) => ["--ro-bind", p, p]),
    "--chdir", cwd,
    ...Object.entries(cleanEnv).flatMap(([k, v]) => ["--setenv", k, String(v)]),
    "--",
    command,
    ...args,
  ];
}

export function runIsolated(
  command: string,
  args: string[],
  options: {
    cwd: string;
    timeoutMs: number;
    extraBinds?: string[];
    extraRoBinds?: string[];
    /** Open a fourth pipe on fd 3 and return what the child wrote to it. */
    evidence?: boolean;
    /** Extra environment for the child, on top of the clean base. */
    env?: Record<string, string>;
  }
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
    ...(options.env ?? {}),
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
      // Toolchains reach their compilers through /etc/alternatives (cc -> gcc-12).
      // Without it the symlink dangles inside the namespace and rustc reports
      // "linker `cc` not found" on a host that has a working compiler.
      ...(existsSync("/etc/alternatives") ? ["--ro-bind", "/etc/alternatives", "/etc/alternatives"] : []),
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
        ...(options.extraBinds ?? []).flatMap((p) => ["--bind", p, p]),
        // Read-only: a directory the deliverable's code can write to is a
        // directory it can replace the next task's runner with. Only the report
        // directory outside the tree is writable.
        ...(options.extraRoBinds ?? []).flatMap((p) => ["--ro-bind", p, p]),
        "--chdir", cwd,
        ...Object.entries(cleanEnv).flatMap(([k, v]) => ["--setenv", k, String(v)]),
        "--",
        command,
        ...args,
      ];
      const proc = spawnSync("bwrap", bwrapArgs, {
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        // fd 3 is the evidence pipe: the runner's reporter writes JSON lines to
        // it, and the verifier reads them. It is a descriptor, not a path, so the
        // deliverable cannot rewrite the results after the run.
        stdio: options.evidence ? ["ignore", "pipe", "pipe", "pipe"] : "pipe",
        maxBuffer: 16 * 1024 * 1024,
        env: { PATH: SANDBOX_PATH },
      });
      result = toResult(proc, true, true, options.evidence === true);
    } else {
      const proc = spawnSync(command, args, {
        cwd,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        stdio: options.evidence ? ["ignore", "pipe", "pipe", "pipe"] : "pipe",
        maxBuffer: 16 * 1024 * 1024,
        env: cleanEnv,
      });
      result = toResult(proc, false, false, options.evidence === true);
    }
  } finally {
    try {
      rmSync(home, { recursive: true, force: true });
    } catch {}
  }

  return result;
}

function toResult(
  proc: ReturnType<typeof spawnSync>,
  namespaced: boolean,
  networkIsolated: boolean,
  withEvidence = false
): SandboxResult {
  const stdout = proc.stdout ? proc.stdout.toString() : "";
  const stderr = proc.stderr ? proc.stderr.toString() : "";
  const evidence = withEvidence ? String(proc.output?.[3] ?? "") : undefined;
  const code = (proc.error as NodeJS.ErrnoException | undefined)?.code;
  // ENOBUFS is the pipe limit, not a clock: the child was killed for printing too
  // much, and reporting that as a timeout would misdescribe what happened.
  const outputLimit = code === "ENOBUFS";
  const timedOut =
    (code === "ETIMEDOUT" || proc.signal === "SIGKILL") && !outputLimit;
  return {
    ok: proc.status === 0,
    stdout,
    stderr,
    ...(evidence === undefined ? {} : { evidence }),
    exitCode: proc.status,
    timedOut,
    outputLimit,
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
