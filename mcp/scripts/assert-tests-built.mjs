/**
 * The compiled suite exists, or the run stops here.
 *
 * The checks live in test-src/ and are compiled into test/ by the build, and test/ is not
 * tracked. So a test run that finds nothing there is a run that passed without running
 * anything - and it exits 0, because an empty suite is not a failure to node. That is the
 * one way this repository can still report a green that means nothing.
 *
 * This is not clever on purpose. It counts files and says which condition it is: the build
 * did not produce the suite, which is a different problem from a test that failed. Any
 * check that tried to decide whether the *right number* of tests appeared would be wrong on
 * the first legitimate change to the suite, and wrong in the direction of a false red.
 */
import { existsSync, readdirSync } from "node:fs";

const DIR = "test";
const files = existsSync(DIR) ? readdirSync(DIR).filter((name) => name.endsWith(".test.js")) : [];

if (files.length === 0) {
  console.error(
    [
      `${DIR}/ holds no compiled test file, so this run would pass without running anything.`,
      "The build is the suspect, not a test: run `npm run build` in mcp/ and check that",
      "test-src/ still compiles into test/. Failing here rather than exiting 0 is the point.",
    ].join(" "),
  );
  process.exit(1);
}
