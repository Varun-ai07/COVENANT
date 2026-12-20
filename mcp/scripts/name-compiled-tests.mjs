/**
 * The checks are written in test-src/<name>.ts and compiled to test/. They are
 * renamed to <name>.test.js so two things agree: node's default discovery runs
 * every .js under test/, and the verifier's substance gate counts them as test
 * files by name. The sources cannot be called *.test.ts themselves: node
 * discovers those too, and it cannot load a .ts file that imports
 * '../src/lib/verify.js'.
 */
import { readdirSync, renameSync } from "node:fs";
import { join } from "node:path";

const dir = "test";
for (const name of readdirSync(dir)) {
  if (!name.endsWith(".js") || name.endsWith(".test.js")) continue;
  renameSync(join(dir, name), join(dir, name.replace(/\.js$/, ".test.js")));
}
