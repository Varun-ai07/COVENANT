/*
 * covenant-init: a reaping init for the COVENANT MCP server.
 *
 * bwrap forks a child that becomes PID 1 in a new PID namespace. When the
 * sandbox ends that child is reparented to this container's PID 1, which never
 * waits, so it stays a zombie and its user namespace lives on: one zombie and
 * one namespace per sandboxed step.
 *
 * Running the server under this wrapper fixes it at the source. As a child
 * subreaper this process adopts anything the server leaves behind and reaps it,
 * so the zombie never exists. PID isolation inside bwrap is untouched.
 *
 * Usage: covenant-init node dist/index.js --stdio
 */
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: %s <command> [args...]\n", argv[0]);
    return 2;
  }

  /* Adopt orphaned descendants instead of letting them fall to PID 1. */
  if (prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0) {
    fprintf(stderr, "covenant-init: PR_SET_CHILD_SUBREAPER failed: %s\n", strerror(errno));
    return 1;
  }

  pid_t child = fork();
  if (child < 0) {
    fprintf(stderr, "covenant-init: fork failed: %s\n", strerror(errno));
    return 1;
  }
  if (child == 0) {
    execvp(argv[1], &argv[1]);
    fprintf(stderr, "covenant-init: exec %s failed: %s\n", argv[1], strerror(errno));
    _exit(127);
  }

  /* Wait for every child, not only the one we started: anything the server
   * leaves behind reparents to us and is reaped here too. */
  int status = 0;
  for (;;) {
    int wstatus = 0;
    pid_t pid = waitpid(-1, &wstatus, 0);
    if (pid < 0) {
      if (errno == EINTR) continue;
      /* ECHILD: nothing is ours right now. That is not the same as "nothing is
       * coming": a descendant can be forked but not yet reparented when the
       * last wait returns, and the child that escapes holds a pid namespace for
       * the life of the host. One window per step is small; a hundred sandboxed
       * steps is a hundred chances, and the measurement caught exactly one
       * escape in a hundred. Wait once more before believing the tree is empty,
       * and go back to blocking if anything arrived. */
      usleep(200000);
      pid = waitpid(-1, &wstatus, WNOHANG);
      if (pid > 0) {
        if (pid == child) status = wstatus;
        continue;
      }
      break;
    }
    if (pid == child) status = wstatus;
  }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}
