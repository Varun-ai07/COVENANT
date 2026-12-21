import { mkdirSync, copyFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
mkdirSync("dist", { recursive: true });
const files = [];
for (const f of readdirSync("src")) {
  copyFileSync(join("src", f), join("dist", f));
  files.push(f);
}
writeFileSync(join("dist", "manifest.json"), JSON.stringify({ files, builtAt: "fixed" }, null, 2));
console.log(`built ${files.length} modules`);
