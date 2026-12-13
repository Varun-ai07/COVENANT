import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./src/constants.js", import.meta.url), "utf8");
if (!src.includes("export")) {
  throw new Error("build: nothing exported");
}
console.log("build ok");
