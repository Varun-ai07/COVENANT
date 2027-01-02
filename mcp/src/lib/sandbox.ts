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
import SANDBOX_BINDS from "./sandbox-binds.json" with { type: "json" };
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
  /**
   * true when a run that was meant to be namespaced failed because bubblewrap could
   * not start, rather than because the command did.
   *
   * This is a fact about the host, so it must not reach a score: eight concurrent
   * sandboxes exhaust a namespace limit and bwrap says so in words that read like a
   * disk error, and a row that scored that would be a false fail about the tree. Set
   * only when bwrap failed twice - once in the step, once in a re-probe - so a tree
   * that prints a bwrap-prefixed line on a healthy host cannot file it.
   */
  sandboxFailed?: boolean;
}

let bwrapProbe: boolean | null = null;

/** How long a re-probe's answer stands before the host is asked again. */
const REPROBE_MAX_AGE_MS = 5000;

/**
 * The re-probe's answer for this scoring run, with when it was asked.
 *
 * A cached "bubblewrap works here" is a fact about the host at one moment, and the host
 * changes under a run: the namespace limit is a threshold, so the same build scores green at
 * four concurrent sandboxes and files namespace failures at eight. The cache is what turns
 * that into a whole run of false fails, so a step that fails with bwrap's own words asks
 * again. The answer is kept only while it is fresh: back-to-back failures are one saturated
 * host and reuse the probe they just paid for, and a failure seconds later asks the host as
 * it is now rather than as it was at the start of the run.
 */
let reprobe: { at: number; ok: boolean } | null = null;

/** Start a scoring run. The re-probe's answer belongs to the run, not to the process. */
export function beginSandboxRun(): void {
  reprobe = null;
}

/** Probe bubblewrap without touching the cache. */
function probeBwrap(): boolean {
  try {
    const probe = spawnSync(
      "bwrap",
      ["--unshare-all", "--die-with-parent", "--ro-bind", "/", "/", "--", "/bin/true"],
      { timeout: 5000, stdio: "pipe" }
    );
    return probe.status === 0;
  } catch {
    return false;
  }
}

/** Is bubblewrap usable here? Probed once, then cached. */
export function sandboxAvailable(): boolean {
  if (bwrapProbe !== null) return bwrapProbe;
  bwrapProbe = probeBwrap();
  return bwrapProbe;
}

/**
 * What a step returns when this host has no sandbox to run it in.
 *
 * There used to be a fallback. When bubblewrap was unavailable the command was spawned as
 * an ordinary child of the verifier - same user, same filesystem, network reachable - and
 * `sandboxFailure` returned false because nothing was namespaced, so the result was scored
 * like any other: the deliverable's code ran unsandboxed and counted towards its verdict.
 * A host condition that changes what a score means is not a step's result; it is the run's
 * refusal, and it is filed as one at every site that scores a step. One answer for the
 * whole host, so no path can reach "score it as normal".
 */
function noSandboxResult(): SandboxResult {
  return {
    ok: false,
    stdout: "",
    stderr:
      "bubblewrap is not available, so the step was not run: the deliverable's code is never executed without a sandbox",
    exitCode: null,
    timedOut: false,
    outputLimit: false,
    networkIsolated: false,
    namespaced: false,
    sandboxFailed: true,
  };
}

/**
 * Did this step fail because the sandbox could not start, rather than because the
 * command did?
 *
 * Three conditions, and each one is doing work. The run had to be meant for a
 * namespace, or there is no sandbox to blame. The child had to exit non-zero, or
 * nothing failed. And bwrap had to say so itself, in the prefix it prints when it
 * cannot set up: a command that fails for its own reasons does not begin that way.
 *
 * Then the re-probe decides. A passing re-probe means the sandbox works now, so the
 * failure is the command's and is scored as it always was; a failing re-probe means
 * the host is the cause. The re-probe is deliberately not cached: the run stays
 * namespaced, so the next step is attempted in the same sandbox and files the same
 * condition, instead of quietly running the deliverable's code unsandboxed.
 */
/**
 * Did bwrap fail to make a namespace, rather than fail to run the command?
 *
 * `bwrap: ` alone is too wide: bwrap reports a command it cannot exec with the same prefix -
 * `bwrap: execvp .../pytest: No such file or directory` is a fact about the tree's own venv,
 * and reading it as a dead host turns a legitimate refusal into the verifier's condition. The
 * namespace failure names the namespace, so the first line has to contain that word.
 *
 * This is the narrower of two guards, and the reason there are two: a probe answer is a fact
 * about the host at one moment, and this is a fact about the string. If bwrap ever rewords the
 * message the match stops firing, and the failure mode is the pre-existing one - a namespace
 * failure under contention scores as a command failure - rather than a false refusal, which is
 * the direction that costs a tree its verdict. The binary matches the same word for the same
 * reason, and the two must agree or a row reads differently on the two sides.
 */
function namespacedFailure(stderr: string): boolean {
  const first = stderr.split("\n")[0] ?? "";
  return first.startsWith("bwrap: ") && first.includes("namespace");
}

function sandboxFailure(stderr: string, exitCode: number | null, namespaced: boolean): boolean {
  if (!namespaced || exitCode === null || exitCode === 0) return false;
  if (!namespacedFailure(stderr)) return false;
  // The probe's ANSWER is what is remembered, not a budget of probes. A prefix is not only a
  // host failure: bwrap reports a command it cannot exec the same way, so a tree whose venv
  // binary is missing fails with "bwrap: execvp ...: No such file or directory" - and a budget
  // already spent read that as a dead host. One probe per run, and its answer stands for the
  // whole run, which is what "one re-probe" was for.
  if (reprobe === null || Date.now() - reprobe.at > REPROBE_MAX_AGE_MS) {
    reprobe = { at: Date.now(), ok: probeBwrap() };
  }
  return !reprobe.ok;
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
    return noSandboxResult();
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
      // One list, shared with the Rust engine through sandbox-binds.json. The two
      // sandboxes are different implementations, but the set of host paths a build
      // may read is one fact: when the lists drifted, the binary mounted
      // /etc/nsswitch.conf and /etc/ld.so.cache and this one did not, so a toolchain
      // that reads either worked in one engine and failed in the other. Every path
      // here is read-only; a directory the deliverable's code can write to is a
      // directory it can replace the next task's runner with.
      ...SANDBOX_BINDS.base.flatMap((p) => ["--ro-bind", p, p]),
      ...SANDBOX_BINDS.optional.filter((p) => existsSync(p)).flatMap((p) => ["--ro-bind", p, p]),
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
  // No sandbox, no step. The fallback that ran the command on the host is gone: see
  // noSandboxResult.
  if (!namespaced) return noSandboxResult();

  try {
    const stdio: ("ignore" | "pipe")[] = options.evidence ? ["ignore", "pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"];
    const child = spawn("bwrap", bwrapArguments(command, args, options, cwd, home, cleanEnv), {
      stdio,
      env: { PATH: SANDBOX_PATH },
    });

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

    const sandboxFailed = sandboxFailure(stderr, child.exitCode, namespaced);
    return {
      ok: !timedOut && !outputLimit && child.exitCode === 0,
      exitCode: child.exitCode,
      stdout,
      stderr,
      evidence: options.evidence ? evidence : undefined,
      timedOut,
      outputLimit,
      namespaced,
      ...(sandboxFailed ? { sandboxFailed: true } : {}),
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
    // The shared list, the same one the Rust engine embeds: one file, so the three
    // argument builders in this module and the binary cannot drift apart. They had.
    ...SANDBOX_BINDS.base.flatMap((p) => ["--ro-bind", p, p]),
    ...SANDBOX_BINDS.optional.filter((p) => existsSync(p)).flatMap((p) => ["--ro-bind", p, p]),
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
  // No sandbox, no step: the same answer as the async path, and for the same reason.
  if (!namespaced) return noSandboxResult();
  let result: SandboxResult;

  try {
    const bwrapArgs = [
      "--unshare-all",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
      // The shared list, the same one the Rust engine embeds. Name resolution and
      // the loader cache come with it: without /etc/hosts a runner that resolves
      // `localhost` fails with EAI_AGAIN, and without /etc/nsswitch.conf a
      // toolchain that reads it works in one engine and not the other. Every path
      // is read-only and the network namespace is still unshared.
      ...SANDBOX_BINDS.base.flatMap((p) => ["--ro-bind", p, p]),
      ...SANDBOX_BINDS.optional.filter((p) => existsSync(p)).flatMap((p) => ["--ro-bind", p, p]),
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
  const sandboxFailed = sandboxFailure(stderr, proc.status, namespaced);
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
    ...(sandboxFailed ? { sandboxFailed: true } : {}),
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
