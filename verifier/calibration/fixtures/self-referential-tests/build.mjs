import { readFileSync } from "node:fs";
const src = readFileSync(new URL("./src/calc.js", import.meta.url), "utf8");
if (!src.includes("export")) throw new Error("build: no exports");
console.log("build ok");
