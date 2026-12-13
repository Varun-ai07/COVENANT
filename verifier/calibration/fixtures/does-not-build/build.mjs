import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./src/broken.js", import.meta.url), "utf8");
if (!src.includes("export function")) {
  throw new Error("build: src/broken.js does not export a function");
}
console.log("build ok");
