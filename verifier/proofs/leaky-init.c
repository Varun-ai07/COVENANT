/*
 * leaky-init: a PID 1 that never waits, for the reaping proof's environment.
 *
 * The reaping proof only means something where a process left behind stays
 * visible. On a host whose PID 1 is systemd - the CI runner - nothing is left
 * behind whether covenant-init reaps or not, so a green there says the assertion
 * stopped tripping on host churn and not that the wrapper reaps anything. This
 * program is the opposite of covenant-init: it starts the command, waits for
 * that one child and for nothing else. Anything a sandbox leaks reparents to it
 * and stays a zombie, holding its pid namespace for as long as the namespace
 * lasts, which is what makes a wrapper that fails to reap fail the proof.
 *
 * It is a test fixture. Do not deploy it: it leaks by design.
 *
 * Usage (see leaky-namespace.mjs, which assembles the namespace):
 *   bwrap --unshare-pid --as-pid-1 --dev-bind / / --proc /proc \
 *     verifier/proofs/leaky-init node verifier/proofs/reaping-flat.mjs --assert-flat
 */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

/* PID 1 has no default signal actions, so a SIGTERM aimed at the run is
 * swallowed unless it is forwarded. A cancelled CI step should end, not hang. */
static volatile pid_t child = -1;
static void forward(int sig) {
  if (child > 0) kill(child, sig);
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s <command> [args...]\n", argv[0]);
    return 2;
  }

  struct sigaction sa;
  sa.sa_handler = forward;
  sa.sa_flags = 0;
  sigemptyset(&sa.sa_mask);
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);

  pid_t pid = fork();
  if (pid < 0) {
    fprintf(stderr, "leaky-init: fork failed: %s\n", strerror(errno));
    return 1;
  }
  if (pid == 0) {
    execvp(argv[1], &argv[1]);
    fprintf(stderr, "leaky-init: exec %s failed: %s\n", argv[1], strerror(errno));
    _exit(127);
  }
  child = pid;

  /* Wait for the command we started, by pid. Everything else that reparents to
   * this process is deliberately left alone; that is the point of the fixture. */
  int status = 0;
  for (;;) {
    pid_t waited = waitpid(pid, &status, 0);
    if (waited == pid) break;
    if (waited < 0 && errno != EINTR) break;
  }
  if (WIFEXITED(status)) return WEXITSTATUS(status);
  if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
  return 1;
}
