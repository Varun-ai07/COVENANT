import { scoreRepository } from "./src/lib/verify.js";
import { execFileSync } from "node:child_process";

const dir = process.argv[2]!;
const sha = process.argv[3]!;
const requirements = process.argv[4] ?? "";

const committed = execFileSync("git", ["-C", "/tmp/pushed", "ls-tree", "-r", "--name-only", sha, "--", "mcp"], { encoding: "utf8" })
  .trim().split("\n").filter(Boolean).map((p) => p.replace(/^mcp\//, ""));

const result = scoreRepository(dir, {
  repoUrl: "https://github.com/Varun-ai07/COVENANT",
  commit: sha,
  requirements,
  depth: "standard",
  install: true,
  committedFiles: committed,
});

console.log(JSON.stringify({
  score: result.score, verdict: result.verdict, band: result.band, commit: result.commit,
  summary: result.summary, metrics: result.metrics, commands: result.commands,
  gates: result.gates.map((g) => ({ id: g.id, passed: g.passed, weight: g.weight, detail: g.detail, reason: g.reason })),
}, null, 2));
