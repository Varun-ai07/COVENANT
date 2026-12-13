import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

const src = readFileSync(new URL("./src/broken.js", import.meta.url), "utf8");
if (!src.includes("export function total")) {
  throw new Error("build: src/broken.js lost its export");
}
// A real build step: every source file has to parse before this ships.
try {
  execFileSync(process.execPath, ["--check", new URL("./src/broken.js", import.meta.url).pathname], {
    stdio: "pipe",
  });
} catch {
  throw new Error("build: src/broken.js does not parse");
}
console.log("build ok");
