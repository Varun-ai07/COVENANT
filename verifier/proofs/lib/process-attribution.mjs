/**
 * Which processes on the table could the harness have created?
 *
 * The reaping proof used to compare a raw count of the host's process table
 * before and after a run of sandboxed steps. That count is not attributable in
 * either direction: the kernel starts and stops threads on its own, so a
 * kworker appearing during the run turns a clean wrapper red, and a wrapper that
 * leaves something behind can be hidden by host processes exiting in the same
 * window.
 *
 * This module answers the narrower question the proof actually asks: of the
 * processes that appeared during the run, which ones could this harness have
 * created? Three rules, in order:
 *
 *   1. A process with no command line that is not a zombie is a kernel thread
 *      (ps prints those with a bracketed name). The harness cannot create one,
 *      and the kernel starts and stops them whenever it likes.
 *   2. Anything descended from the harness pid is the harness's own work: the
 *      sandboxed steps, and anything they fork.
 *   3. Anything that started inside the window and was reparented to this
 *      process tree's reaper - PID 1, or a subreaper such as covenant-init that
 *      sits above the harness - is an escaped descendant. It is no longer a
 *      child of the harness, but nothing else on the host hands a process it
 *      just created to the harness's own init.
 *
 * Everything else is unattributable: host churn. It is printed so a reader can
 * see it, and it can never fail the proof.
 *
 * Read straight from /proc rather than through ps, so the measurement spawns no
 * processes of its own to find in the table it is measuring.
 */
import { readFileSync, readdirSync, readlinkSync } from "node:fs";

/** /proc reports start times in USER_HZ, which is 100 on every Linux. */
export const USER_HZ = 100;

/** A start time this close to the window boundary still counts as inside it. */
const START_SLACK_TICKS = 2;

const MAX_ARGS = 160;

/** Seconds since boot, in the same ticks /proc/PID/stat reports start times in. */
export function readUptimeTicks() {
  const [up] = readFileSync("/proc/uptime", "utf-8").trim().split(/\s+/);
  const seconds = Number(up);
  if (!Number.isFinite(seconds)) throw new Error(`/proc/uptime is not a number: ${up}`);
  return Math.round(seconds * USER_HZ);
}

function displayArgs(comm, cmdline, state) {
  const text = cmdline || (state === "Z" ? `[${comm}] <defunct>` : `[${comm}]`);
  return text.slice(0, MAX_ARGS);
}

/**
 * Every process in this pid namespace, with the fields attribution needs.
 *
 * cmdlineKnown is false when /proc/PID/cmdline could not be read (a process
 * exiting mid-read, or a host that hides other users' processes). Such a row is
 * neither a kernel thread nor attributable; it is reported as unattributable so
 * an unreadable table can never be mistaken for a clean one.
 */
export function readProcessTable() {
  const rows = [];
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    let stat;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, "utf-8");
    } catch {
      continue; // gone between readdir and read
    }
    const open = stat.indexOf("(");
    const close = stat.lastIndexOf(")");
    if (open < 0 || close < open) continue;
    const comm = stat.slice(open + 1, close);
    // Fields after the parenthesised command name: 3 state, 4 ppid, 22 starttime.
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const state = fields[0] ?? "";
    const ppid = Number(fields[1]);
    const starttime = Number(fields[19]);
    if (!Number.isFinite(ppid) || !Number.isFinite(starttime)) continue;
    let cmdline = "";
    let cmdlineKnown = true;
    try {
      cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf-8").replace(/\0/g, " ").trim();
    } catch {
      cmdlineKnown = false;
    }
    rows.push({
      pid,
      ppid,
      state,
      starttime,
      comm,
      cmdline,
      cmdlineKnown,
      args: displayArgs(comm, cmdline, state),
    });
  }
  return rows;
}

/** The pid namespace a process is in, as the kernel names it, or null if it is gone. */
export function readNamespace(pid) {
  try {
    return readlinkSync(`/proc/${pid}/ns/pid`);
  } catch {
    return null;
  }
}

/**
 * Classify every row as kernel-thread, attributable or unattributable.
 *
 * windowStartTicks is the /proc uptime tick the run started at. The harness and
 * its ancestors are attributable: they are the tree being judged, and they are
 * present before and after, so they never move a count.
 *
 * The one thing parentage cannot separate: a process the harness's own init
 * starts during the window looks exactly like an escaped child that reparented
 * to it during the window. Both are attributed, and the printed line names the
 * command, so a reader sees `systemd-resolve` where they expected a sandbox
 * child. The alternative - trusting init - is the loosening this proof exists to
 * avoid.
 */
export function attribute(table, { harnessPid, windowStartTicks, slack = START_SLACK_TICKS }) {
  const byPid = new Map(table.map((row) => [row.pid, row]));

  // The harness's own ancestors: PID 1 and any subreaper between it and the
  // harness (covenant-init is one). An escaped sandbox child reparents to the
  // nearest of these, not necessarily to PID 1, so a rule that only looked at
  // PID 1 would be blind to the wrapper this proof exists to validate.
  const reapers = new Set();
  for (let pid = harnessPid, guard = 0; pid > 0 && guard < 4096 && !reapers.has(pid); guard++) {
    reapers.add(pid);
    const row = byPid.get(pid);
    if (!row || row.ppid === pid || row.ppid <= 0) break;
    pid = row.ppid;
  }

  const isDescendant = (pid) => {
    const seen = new Set([pid]);
    let row = byPid.get(pid);
    while (row && row.ppid > 0 && !seen.has(row.ppid)) {
      if (row.ppid === harnessPid) return true;
      seen.add(row.ppid);
      row = byPid.get(row.ppid);
    }
    return false;
  };

  const rows = table.map((row) => {
    if (row.pid === harnessPid) return { ...row, kind: "attributable", reason: "harness" };
    if (reapers.has(row.pid)) return { ...row, kind: "attributable", reason: "ancestor of the harness" };
    if (!row.cmdlineKnown) return { ...row, kind: "unattributable", reason: "command line unreadable" };
    if (row.cmdline === "" && row.state !== "Z") {
      return { ...row, kind: "kernel-thread", reason: "no command line, not a zombie" };
    }
    if (isDescendant(row.pid)) return { ...row, kind: "attributable", reason: "descendant of the harness" };
    if (reapers.has(row.ppid) && row.starttime >= windowStartTicks - slack) {
      return { ...row, kind: "attributable", reason: "reparented inside the window" };
    }
    return {
      ...row,
      kind: "unattributable",
      reason: reapers.has(row.ppid) ? "reparented before the window" : "not in the harness tree",
    };
  });

  const counts = { seen: rows.length, kernelThreads: 0, attributable: 0, unattributable: 0 };
  for (const row of rows) {
    if (row.kind === "kernel-thread") counts.kernelThreads += 1;
    else if (row.kind === "attributable") counts.attributable += 1;
    else counts.unattributable += 1;
  }
  return { rows, counts };
}

/**
 * Judge a run by attribution: which processes and pid namespaces could the
 * harness have created, and did any of them appear while it ran?
 *
 * A leak only ever adds, so the assertion is on growth. Growth means: an
 * attributable process that was not on the table before, or a pid namespace
 * held by an attributable process that was not held before. Host churn of
 * either sign is invisible to it, which is the point: a negative raw delta can
 * no longer hide a leak, and a busy host can no longer fail a clean wrapper.
 */
export function assess({
  beforeTable,
  afterTable,
  harnessPid,
  windowStartTicks,
  namespaceOf = readNamespace,
  slack,
}) {
  const context = { harnessPid, windowStartTicks, slack };
  const before = attribute(beforeTable, context);
  const after = attribute(afterTable, context);

  const beforeByPid = new Map(beforeTable.map((row) => [row.pid, row]));
  const appeared = after.rows.filter((row) => {
    const previous = beforeByPid.get(row.pid);
    // A reused pid is a different process, not the one that was there before.
    return !previous || previous.starttime !== row.starttime;
  });
  const appearedAttributable = appeared.filter((row) => row.kind === "attributable");

  const namespacesOf = (side) => {
    const found = new Set();
    for (const row of side.rows) {
      if (row.kind !== "attributable") continue;
      const namespace = namespaceOf(row.pid);
      if (namespace) found.add(namespace);
    }
    return found;
  };
  const namespacesBefore = namespacesOf(before);
  const namespacesAfter = namespacesOf(after);
  const newNamespaces = [...namespacesAfter].filter((namespace) => !namespacesBefore.has(namespace));

  const zombiesOf = (side) =>
    side.rows.filter((row) => row.kind === "attributable" && row.state === "Z").length;
  const beforeCounts = {
    processes: before.counts.attributable,
    zombies: zombiesOf(before),
    namespaces: namespacesBefore.size,
  };
  const afterCounts = {
    processes: after.counts.attributable,
    zombies: zombiesOf(after),
    namespaces: namespacesAfter.size,
  };
  const delta = {
    processes: afterCounts.processes - beforeCounts.processes,
    zombies: afterCounts.zombies - beforeCounts.zombies,
    namespaces: afterCounts.namespaces - beforeCounts.namespaces,
  };

  const grew = [];
  if (appearedAttributable.length > 0) grew.push({ what: "processes", by: appearedAttributable.length });
  if (newNamespaces.length > 0) grew.push({ what: "namespaces", by: newNamespaces.length });

  return {
    before,
    after,
    beforeCounts,
    afterCounts,
    delta,
    appeared,
    appearedAttributable,
    namespacesBefore,
    namespacesAfter,
    newNamespaces,
    grew,
  };
}
