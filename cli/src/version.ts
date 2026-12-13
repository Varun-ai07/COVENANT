/**
 * CLI version — read from package.json so the manifest is the only place a
 * version number is written. Resolves the same from src/ (tsx) and dist/
 * (published build), because both sit one level under the package root.
 */
import { readFileSync } from "node:fs";

const pkg = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf-8"),
) as { version: string };

export const VERSION: string = pkg.version;
