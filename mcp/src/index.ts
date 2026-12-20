#!/usr/bin/env node
/**
 * COVENANT MCP Server — entry point.
 *
 * Usage:
 *   node dist/index.js --stdio          # stdio transport (for Claude Code, Cursor, etc.)
 *   node dist/index.js --http           # HTTP transport (for remote clients)
 *   node dist/index.js                  # defaults to stdio
 *   MCP_HTTP_PORT=3001 node dist/index.js --http  # custom HTTP port
 *
 * Security:
 *   - HTTP mode requires MCP_API_KEY env var for authentication
 *   - stdio mode is for trusted local use (same-machine CLI)
 *   - Set PRIVATE_KEY env var for autonomous transaction signing
 */
import { createServer } from "./server.js";
import { createStdioTransport } from "./transports/stdio.js";
import { startHttpServer } from "./transports/http.js";
import { CHAIN, HTTP_PORT, getConnectedChainId, validateConfig } from "./config.js";
import { AutoVerifier } from "./auto-verifier.js";
import { eventWatcher } from "./lib/event-watcher.js";

let autoVerifier: AutoVerifier | null = null;

async function main(): Promise<void> {
  validateConfig();

  const args = process.argv.slice(2);
  const useHttp = args.includes("--http");
  const useStdio = args.includes("--stdio") || !useHttp;
  // The auto-verifier signs verdicts, and a passing verdict releases escrow, so
  // it moves money. That is opt-in: it runs only when --auto-verify is passed.
  // --no-auto-verify is still accepted, and is now the default.
  const autoVerify = args.includes("--auto-verify") && !args.includes("--no-auto-verify");

  if (useHttp && useStdio) {
    console.error("[ERROR] Cannot use both --stdio and --http. Pick one.");
    process.exit(1);
  }

  if (useHttp) {
    console.error("[BOOT] Starting COVENANT MCP Server in HTTP mode...");
    await startHttpServer(() => createServer(), HTTP_PORT);
    console.error("[BOOT] Server is ready. POST to /mcp to interact.");
  } else {
    console.error("[BOOT] Starting COVENANT MCP Server in stdio mode...");
    const server = createServer();
    const transport = createStdioTransport();
    await server.connect(transport);
    console.error("[BOOT] Server is ready. Waiting for MCP messages on stdin...");
  }

  // Start event watcher for real-time event subscriptions
  try {
    await eventWatcher.start();
    console.error("[BOOT] Event watcher started.");
  } catch (e) {
    console.error("[BOOT] Event watcher failed to start (falling back to polling):", e);
  }

  if (autoVerify) {
    // The verifier signs with a key, so it must sign for the chain the RPC
    // actually serves. Refuse to give it a key when the configured chain and
    // the RPC disagree, and when the chain is not the one the verifier can sign
    // for (it builds its transactions on Base Sepolia). Without a key it runs
    // read-only and cannot move escrow.
    const signingKey = await autoVerifySigningKey();
    autoVerifier = new AutoVerifier({
      rpcUrl: process.env.BASE_SEPOLIA_RPC_URL || process.env.RPC_URL || "https://sepolia.base.org",
      privateKey: signingKey,
      pollIntervalMs: 15000,
      maxConcurrent: 3,
    });
    autoVerifier.start().catch((e) => {
      console.error("[AutoVerifier] Failed to start:", e);
    });
  } else {
    console.error("[AutoVerifier] Disabled (default). Pass --auto-verify to let it sign verdicts and move escrow.");
  }

  // Graceful shutdown — stop auto-verifier, clean temp dirs.
  // Each step is guarded: a throw here used to escape the handler and take the
  // process down with a stack trace instead of a clean exit.
  const shutdown = () => {
    console.error("[BOOT] Shutting down...");
    try {
      if (autoVerifier) autoVerifier.stop();
    } catch (error) {
      console.error("[BOOT] AutoVerifier stop failed:", error);
    }
    try {
      eventWatcher.stop();
    } catch (error) {
      console.error("[BOOT] Event watcher stop failed:", error);
    }
    process.exit(0);
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

/**
 * The key the auto-verifier may sign with, or undefined to keep it read-only.
 *
 * Two conditions, both checked against the live RPC:
 *   - the RPC must serve the chain the server is configured for, and
 *   - that chain must be the one the verifier builds its transactions on
 *     (Base Sepolia, 84532).
 * A mismatch is reported, never papered over: signing for the wrong chain id
 * produces a transaction the node rejects, and a verdict nobody can verify.
 */
async function autoVerifySigningKey(): Promise<string | undefined> {
  const key = process.env.PRIVATE_KEY || undefined;
  if (!key) {
    console.error("[AutoVerifier] No PRIVATE_KEY: running read-only, it cannot record verdicts.");
    return undefined;
  }
  let rpcChainId: number;
  try {
    rpcChainId = await getConnectedChainId();
  } catch (e) {
    console.error("[AutoVerifier] Cannot read the RPC's chain id, refusing to sign:", e);
    return undefined;
  }
  if (rpcChainId !== CHAIN.id) {
    console.error(
      `[AutoVerifier] Refusing to sign: the configured chain is ${CHAIN.id} but the RPC serves ${rpcChainId}. ` +
        `Point RPC_URL at the configured chain, or the chain id at the RPC. Running read-only.`
    );
    return undefined;
  }
  if (rpcChainId !== 84532) {
    console.error(
      `[AutoVerifier] Refusing to sign on chain ${rpcChainId}: this verifier signs Base Sepolia (84532) transactions. ` +
        `Running read-only so no verdict is signed for the wrong chain id.`
    );
    return undefined;
  }
  return key;
}

main().catch((err) => {
  console.error("[FATAL]", err);
  process.exit(1);
});
