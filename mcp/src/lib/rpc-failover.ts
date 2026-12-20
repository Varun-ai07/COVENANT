/**
 * More than one endpoint, and a record of which one answered.
 *
 * sepolia.base.org returned "RPC Request failed" eighteen times in one window.
 * While it was down the loop saw no TaskSubmitted events at all, so a task could
 * sit Submitted with nobody looking, and there was no way to tell a dead endpoint
 * from a lookback that did not work. Each request now tries the endpoints in
 * order and logs the one that served it.
 */

export const DEFAULT_RPC_URLS = [
  "https://sepolia.base.org",
  "https://base-sepolia.publicnode.com",
  "https://base-sepolia.drpc.org",
];

export function rpcUrls(): string[] {
  const configured = (process.env.COVENANT_RPC_URLS ?? "")
    .split(",")
    .map((u) => u.trim())
    .filter(Boolean);
  const primary = (process.env.BASE_SEPOLIA_RPC_URL ?? process.env.RPC_URL ?? "").trim();
  const all = [...(primary ? [primary] : []), ...configured, ...DEFAULT_RPC_URLS];
  return [...new Set(all)];
}

/** The endpoint that served the last successful request, for a status line. */
export let lastServingUrl: string | null = null;

export function describeRpcServing(): string {
  return lastServingUrl ?? "no successful request yet";
}

type Requester = { request: (args: { method: string; params?: unknown }) => Promise<unknown> };

/**
 * A transport that fails over. viem's own fallback ranks endpoints by latency
 * and hides which one answered; this one keeps the order an operator chose and
 * says so, because "which RPC is this node on" was the question that took an
 * hour to answer.
 */
export function failoverTransport(clients: Requester[], urls: string[]) {
  return {
    ...clients[0],
    async request(args: { method: string; params?: unknown }) {
      let lastError: unknown;
      for (let i = 0; i < clients.length; i++) {
        try {
          const result = await clients[i]!.request(args);
          if (i > 0) console.error(`[AutoVerifier] RPC ${urls[i]} served ${args.method} after ${urls[0]} failed`);
          lastServingUrl = urls[i] ?? null;
          return result;
        } catch (err) {
          lastError = err;
        }
      }
      throw lastError ?? new Error("every RPC endpoint failed");
    },
  };
}
