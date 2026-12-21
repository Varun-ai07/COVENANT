/**
 * The attribution rules the reaping proof asserts on.
 *
 * The proof's value is that it fails for a real leak. These cases pin that down
 * with tables instead of a host: a wrapper that leaves a process or a pid
 * namespace behind must be red, and host churn of either sign must be green.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { assess, attribute } from "./process-attribution.mjs";

const HARNESS = 4000;
// The subreaper the harness runs under in CI: `covenant-init node ...`.
const SUBREAPER = 3000;
const WINDOW = 10_000; // uptime tick the run started at
const INSIDE = WINDOW + 500;
const BEFORE = WINDOW - 5_000;

const proc = (pid, ppid, starttime, { comm = "node", cmdline = "node step", state = "S" } = {}) => ({
  pid,
  ppid,
  starttime,
  state,
  comm,
  cmdline,
  cmdlineKnown: true,
  args: cmdline || `[${comm}]`,
});

/** A table holding the harness tree and nothing else. */
const harnessTree = () => [
  proc(1, 0, 10, { comm: "systemd", cmdline: "/sbin/init" }),
  proc(SUBREAPER, 1, BEFORE, { comm: "covenant-init", cmdline: "covenant-init node proof.mjs" }),
  proc(HARNESS, SUBREAPER, WINDOW - 100, { comm: "node", cmdline: "node reaping-flat.mjs" }),
];

const namespaces = (map) => (pid) => map[pid] ?? null;

const kinds = (rows) => rows.map((row) => `${row.pid}:${row.kind}`).join(" ");

test("a kernel thread that started during the run is excluded, not a leak", () => {
  const beforeTable = harnessTree();
  const afterTable = [
    ...beforeTable,
    proc(500, 2, INSIDE, { comm: "kworker/3:3", cmdline: "" }),
    proc(501, 2, INSIDE, { comm: "kworker/1:3", cmdline: "" }),
  ];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.equal(run.after.counts.kernelThreads, 2);
  assert.equal(run.appearedAttributable.length, 0);
  assert.deepEqual(run.grew, []);
  assert.match(kinds(run.appeared), /500:kernel-thread/);
});

test("a zombie left behind by a sandboxed step is a leak", () => {
  const beforeTable = harnessTree();
  const afterTable = [...beforeTable, proc(6000, HARNESS, INSIDE, { comm: "sh", cmdline: "", state: "Z" })];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  // A zombie has no command line either. It is not a kernel thread.
  assert.equal(run.after.counts.kernelThreads, 0);
  assert.equal(run.appearedAttributable.length, 1);
  assert.deepEqual(run.grew, [{ what: "processes", by: 1 }]);
});

test("a leaked pid namespace is a leak even when no process was left behind", () => {
  const beforeTable = harnessTree();
  const afterTable = [...beforeTable, proc(6001, 1, INSIDE, { comm: "bwrap", cmdline: "bwrap --unshare-pid sh -c echo step" })];
  const run = assess({
    beforeTable,
    afterTable,
    harnessPid: HARNESS,
    windowStartTicks: WINDOW,
    namespaceOf: namespaces({ 1: "pid:[1]", [SUBREAPER]: "pid:[1]", [HARNESS]: "pid:[1]", 6001: "pid:[2]" }),
  });
  assert.deepEqual(run.newNamespaces, ["pid:[2]"]);
  assert.deepEqual(run.grew, [{ what: "processes", by: 1 }, { what: "namespaces", by: 1 }]);
});

test("an escape reparented to PID 1 inside the window is attributed", () => {
  const beforeTable = harnessTree();
  const afterTable = [...beforeTable, proc(6002, 1, INSIDE, { comm: "sh", cmdline: "sh -c echo step" })];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.equal(run.appearedAttributable.length, 1);
  assert.equal(run.appearedAttributable[0].reason, "reparented inside the window");
});

test("an escape reparented to the subreaper above the harness is attributed", () => {
  const beforeTable = harnessTree();
  const afterTable = [...beforeTable, proc(6003, SUBREAPER, INSIDE, { comm: "sh", cmdline: "sh -c echo step" })];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.equal(run.appearedAttributable.length, 1);
});

test("a host process that started before the window and reparented to init is not a leak", () => {
  const beforeTable = harnessTree();
  // The 142 zombies from earlier unwrapped runs that DEPLOYMENT.md describes.
  const afterTable = [...beforeTable, proc(7000, 1, BEFORE, { comm: "sh", cmdline: "", state: "Z" })];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.equal(run.appearedAttributable.length, 0);
  assert.equal(run.appeared[0].reason, "reparented before the window");
  assert.deepEqual(run.grew, []);
});

test("host churn outside the harness tree is reported and cannot fail the proof", () => {
  const beforeTable = harnessTree();
  const afterTable = [
    ...beforeTable,
    proc(7100, 1200, INSIDE, { comm: "chronyd", cmdline: "/usr/sbin/chronyd -f 1" }),
    proc(7101, 1200, INSIDE, { comm: "unattended-upgr", cmdline: "/usr/bin/python3 /usr/share/unattended-upgrades" }),
  ];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.equal(run.after.counts.unattributable, 2);
  assert.deepEqual(run.grew, []);
  assert.equal(run.appeared.length, 2);
});

test("a negative raw delta still fails when a leak is present", () => {
  const beforeTable = [
    ...harnessTree(),
    proc(8000, 1, BEFORE, { comm: "chronyd", cmdline: "/usr/sbin/chronyd" }),
    proc(8001, 1, BEFORE, { comm: "rsyslogd", cmdline: "/usr/sbin/rsyslogd" }),
    proc(8002, 1, BEFORE, { comm: "cron", cmdline: "/usr/sbin/cron" }),
  ];
  const afterTable = [
    ...harnessTree(),
    proc(8000, 1, BEFORE, { comm: "chronyd", cmdline: "/usr/sbin/chronyd" }),
    proc(6004, HARNESS, INSIDE, { comm: "sh", cmdline: "", state: "Z" }),
  ];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  // The host lost two processes and the tree left one behind: raw is -1.
  assert.equal(run.delta.processes, 1);
  assert.deepEqual(run.grew, [{ what: "processes", by: 1 }]);
});

test("a clean run over a busy host is green", () => {
  const beforeTable = harnessTree();
  const afterTable = [
    ...beforeTable,
    proc(9000, 2, INSIDE, { comm: "kworker/u8:1", cmdline: "" }),
    proc(9001, 1200, INSIDE, { comm: "systemd-resolve", cmdline: "/usr/lib/systemd/systemd-resolve" }),
    proc(9002, 1, BEFORE, { comm: "rsyslogd", cmdline: "/usr/sbin/rsyslogd" }),
  ];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.deepEqual(run.grew, []);
  assert.equal(run.appeared.length, 3);
});

test("a process the harness's own init starts inside the window is attributed, and named", () => {
  // The remaining surface parentage cannot separate: an escaped child that
  // reparented to init and a service init started both have init as their parent
  // and both started inside the window. Attribution takes the process and the
  // printed line says which command it was, rather than trusting init and losing
  // the escape with it.
  const beforeTable = harnessTree();
  const afterTable = [
    ...beforeTable,
    proc(9003, 1, INSIDE, { comm: "systemd-resolve", cmdline: "/usr/lib/systemd/systemd-resolve" }),
  ];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.deepEqual(run.grew, [{ what: "processes", by: 1 }]);
  assert.equal(run.appearedAttributable[0].args, "/usr/lib/systemd/systemd-resolve");
});

test("a descendant several levels down is attributed", () => {
  const beforeTable = harnessTree();
  const afterTable = [
    ...beforeTable,
    proc(9500, HARNESS, INSIDE, { comm: "bwrap", cmdline: "bwrap --unshare-pid sh -c echo step" }),
    proc(9501, 9500, INSIDE, { comm: "sh", cmdline: "sh -c echo step" }),
    proc(9502, 9501, INSIDE, { comm: "echo", cmdline: "echo step" }),
  ];
  const run = assess({ beforeTable, afterTable, harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.equal(run.appearedAttributable.length, 3);
});

test("the harness itself is attributable but never counts as something that appeared", () => {
  const beforeTable = harnessTree();
  const run = assess({ beforeTable, afterTable: harnessTree(), harnessPid: HARNESS, windowStartTicks: WINDOW });
  // The harness and its two ancestors: the tree, present in both readings.
  assert.equal(run.before.counts.attributable, 3);
  assert.equal(run.appeared.length, 0);
  assert.deepEqual(run.grew, []);
});

test("an unreadable command line is unattributable, not a kernel thread", () => {
  const table = [
    ...harnessTree(),
    proc(7300, 1200, INSIDE, { comm: "python3", cmdline: "" }),
  ].map((row) => (row.pid === 7300 ? { ...row, cmdlineKnown: false, cmdline: "" } : row));
  const { rows } = attribute(table, { harnessPid: HARNESS, windowStartTicks: WINDOW });
  const row = rows.find((candidate) => candidate.pid === 7300);
  assert.equal(row.kind, "unattributable");
  assert.equal(row.reason, "command line unreadable");
});

test("a broken parent chain terminates", () => {
  const table = [
    proc(HARNESS, 7777, WINDOW - 100, { comm: "node", cmdline: "node reaping-flat.mjs" }),
    proc(7777, 7778, BEFORE, { comm: "sh", cmdline: "sh" }),
    proc(7778, 7777, BEFORE, { comm: "sh", cmdline: "sh" }),
  ];
  const { rows } = attribute(table, { harnessPid: HARNESS, windowStartTicks: WINDOW });
  assert.equal(rows.find((row) => row.pid === HARNESS).kind, "attributable");
  assert.equal(rows.length, 3);
});
