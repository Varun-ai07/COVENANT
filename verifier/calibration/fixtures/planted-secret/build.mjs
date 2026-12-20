import { readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const srcDir = new URL("./src/", import.meta.url);
for (const name of readdirSync(srcDir)) {
  if (!name.endsWith(".js")) continue;
  execFileSync(process.execPath, ["--check", fileURLToPath(new URL(name, srcDir))]);
}
console.log("build ok");
