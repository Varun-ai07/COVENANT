import { pathToFileURL } from "node:url";
import { join } from "node:path";

/**
 * Redirect the engine the corpus imports to another build of it.
 *
 * The corpus imports `mcp/dist/lib/*.js` by absolute path. A guard mutation
 * builds a patched engine somewhere else, and this hook makes the corpus load
 * that one instead, so the mutation harness never touches the real build.
 */
export async function resolve(specifier, context, next) {
  const resolved = await next(specifier, context);
  const dir = process.env.COVENANT_ENGINE_DIR;
  if (!dir || !resolved.url || !resolved.url.includes("/mcp/dist/")) return resolved;
  const rel = resolved.url.split("/mcp/dist/")[1];
  return { ...resolved, url: pathToFileURL(join(dir, rel)).href, shortCircuit: true };
}
