/**
 * WebSocket-based real-time event watcher for COVENANT contracts.
 * Replaces polling with push-based subscriptions via viem's watchContractEvent.
 * Falls back to HTTP polling if WebSocket transport is unavailable.
 */
import { parseAbiItem, decodeEventLog, } from "viem";
import { CONTRACTS, RPC_URL, loadAbi, getPublicClient } from "../config.js";
import { loadStore, saveStore } from "./store.js";
function buildSubscriptions() {
    const escrowAbi = loadAbi("TaskEscrow");
    const identityAbi = loadAbi("AgentRegistry");
    const disputeAbi = loadAbi("DisputeArbitration");
    return [
        {
            name: "TaskCreated",
            contractKey: "CovenantEscrow",
            contractAddress: CONTRACTS.TaskEscrow,
            abi: escrowAbi,
            eventAbi: "event TaskCreated(uint256 indexed taskId, address indexed client, bytes32 metaHash)",
        },
        {
            name: "TaskSubmitted",
            contractKey: "CovenantEscrow",
            contractAddress: CONTRACTS.TaskEscrow,
            abi: escrowAbi,
            eventAbi: "event TaskSubmitted(uint256 indexed taskId, address indexed worker, bytes32 deliverableHash)",
        },
        {
            name: "TaskCompleted",
            contractKey: "CovenantEscrow",
            contractAddress: CONTRACTS.TaskEscrow,
            abi: escrowAbi,
            eventAbi: "event TaskCompleted(uint256 indexed taskId, uint128 payout)",
        },
        {
            name: "AgentRegistered",
            contractKey: "CovenantIdentity",
            contractAddress: CONTRACTS.AgentRegistry,
            abi: identityAbi,
            eventAbi: "event AgentRegistered(address indexed agent, uint96 stake)",
        },
        {
            name: "DisputeCreated",
            contractKey: "CovenantArbitration",
            contractAddress: CONTRACTS.DisputeArbitration,
            abi: disputeAbi,
            eventAbi: "event DisputeCreated(uint256 indexed disputeId, uint256 indexed taskId, address indexed disputant)",
        },
    ];
}
// ============================================================
// Singleton Event Watcher
// ============================================================
const STORE_NAME = "covenant-events";
const MAX_EVENTS = 5000;
const RECONNECT_BASE_MS = 2000;
const RECONNECT_MAX_MS = 60000;
const POLL_FALLBACK_MS = 15000;
/**
 * Convert a decoded event payload into something JSON can hold.
 * bigint becomes a decimal string; arrays and plain objects are walked.
 */
function toJsonSafe(value) {
    if (typeof value === "bigint")
        return value.toString();
    if (Array.isArray(value))
        return value.map(toJsonSafe);
    if (value && typeof value === "object") {
        const out = {};
        for (const [key, inner] of Object.entries(value)) {
            out[key] = toJsonSafe(inner);
        }
        return out;
    }
    return value;
}
class EventWatcher {
    client;
    unwatchers = [];
    callbacks = new Map();
    globalCallbacks = new Set();
    state;
    isRunning = false;
    reconnectAttempts = 0;
    pollTimer = null;
    useWebSocket;
    constructor() {
        this.client = getPublicClient();
        this.state = this.loadState();
        this.useWebSocket = this.detectWebSocketSupport();
    }
    detectWebSocketSupport() {
        const wsUrl = RPC_URL.replace(/^http/, "ws");
        if (wsUrl.startsWith("wss://") || wsUrl.startsWith("ws://")) {
            return true;
        }
        return false;
    }
    loadState() {
        const saved = loadStore(STORE_NAME, {
            events: [],
            lastBlock: 0n,
            startedAt: Date.now(),
        });
        // Restore bigint from JSON
        saved.lastBlock = BigInt(saved.lastBlock || 0);
        saved.events = saved.events.map((e) => ({
            ...e,
            blockNumber: BigInt(e.blockNumber || 0),
        }));
        return saved;
    }
    saveState() {
        // Event args are decoded by viem and routinely carry bigints. JSON has no
        // bigint, so a bare JSON.stringify threw "Do not know how to serialize a
        // BigInt" on every write of the store — on startup and again on shutdown,
        // where the throw escaped stop() and killed the process.
        const serializable = {
            ...this.state,
            lastBlock: this.state.lastBlock.toString(),
            events: this.state.events.slice(-MAX_EVENTS).map((e) => ({
                ...e,
                blockNumber: e.blockNumber.toString(),
                args: toJsonSafe(e.args),
            })),
        };
        saveStore(STORE_NAME, serializable);
    }
    // ─── Public API ──────────────────────────────────────────────
    /**
     * Start watching for contract events.
     */
    async start() {
        if (this.isRunning) {
            console.error("[EventWatcher] Already running");
            return;
        }
        console.error("[EventWatcher] Starting...");
        this.isRunning = true;
        this.reconnectAttempts = 0;
        // Catch up on missed events since last shutdown
        await this.catchUp();
        if (this.useWebSocket) {
            await this.startWebSocketWatchers();
        }
        else {
            console.error("[EventWatcher] No WebSocket support, using HTTP polling");
            this.startPolling();
        }
        console.error(`[EventWatcher] Watching ${this.unwatchers.length} event types. ` +
            `Last block: ${this.state.lastBlock}`);
    }
    /**
     * Stop all watchers and persist state.
     */
    stop() {
        if (!this.isRunning)
            return;
        console.error("[EventWatcher] Stopping...");
        // Unsubscribe from all WebSocket watchers
        for (const unwatch of this.unwatchers) {
            try {
                unwatch();
            }
            catch { }
        }
        this.unwatchers = [];
        // Stop polling fallback
        if (this.pollTimer) {
            clearInterval(this.pollTimer);
            this.pollTimer = null;
        }
        this.isRunning = false;
        // Persisting state is best effort: a shutdown that throws takes the whole
        // process with it, which is exactly what happened on every stop().
        try {
            this.saveState();
        }
        catch (error) {
            console.error("[EventWatcher] Could not persist state on stop:", error);
        }
        console.error("[EventWatcher] Stopped");
    }
    /**
     * Subscribe to a specific event type.
     */
    subscribe(eventName, callback) {
        if (!this.callbacks.has(eventName)) {
            this.callbacks.set(eventName, new Set());
        }
        this.callbacks.get(eventName).add(callback);
        // Return unsubscribe function
        return () => {
            this.callbacks.get(eventName)?.delete(callback);
        };
    }
    /**
     * Subscribe to all events.
     */
    subscribeAll(callback) {
        this.globalCallbacks.add(callback);
        return () => {
            this.globalCallbacks.delete(callback);
        };
    }
    /**
     * Query events from persistent store with optional filters.
     */
    getRecentEvents(filter = {}) {
        let events = [...this.state.events];
        if (filter.eventName) {
            events = events.filter((e) => e.eventName === filter.eventName);
        }
        if (filter.contract) {
            events = events.filter((e) => e.contract === filter.contract);
        }
        if (filter.fromBlock !== undefined) {
            events = events.filter((e) => e.blockNumber >= filter.fromBlock);
        }
        if (filter.toBlock !== undefined) {
            events = events.filter((e) => e.blockNumber <= filter.toBlock);
        }
        // Return most recent first
        events.reverse();
        if (filter.limit && filter.limit > 0) {
            events = events.slice(0, filter.limit);
        }
        return events;
    }
    /**
     * Get watcher stats.
     */
    getStats() {
        return {
            totalEvents: this.state.events.length,
            lastBlock: this.state.lastBlock.toString(),
            isRunning: this.isRunning,
            useWebSocket: this.useWebSocket,
            reconnectAttempts: this.reconnectAttempts,
        };
    }
    // ─── Internal ────────────────────────────────────────────────
    /**
     * Catch up on events missed while the watcher was stopped.
     */
    async catchUp() {
        try {
            const currentBlock = await this.client.getBlockNumber();
            if (this.state.lastBlock === 0n) {
                // First run — start from current block
                this.state.lastBlock = currentBlock;
                this.saveState();
                console.error(`[EventWatcher] First run, starting from block ${currentBlock}`);
                return;
            }
            if (currentBlock <= this.state.lastBlock) {
                console.error(`[EventWatcher] No missed blocks (last: ${this.state.lastBlock}, current: ${currentBlock})`);
                return;
            }
            console.error(`[EventWatcher] Catching up blocks ${this.state.lastBlock + 1n} → ${currentBlock}`);
            // Process in batches of 500 blocks
            let from = this.state.lastBlock + 1n;
            const batchSize = 500n;
            while (from <= currentBlock) {
                const to = from + batchSize > currentBlock ? currentBlock : from + batchSize - 1n;
                await this.indexBlockRange(from, to);
                from = to + 1n;
            }
            this.saveState();
            console.error(`[EventWatcher] Caught up. Total events: ${this.state.events.length}`);
        }
        catch (error) {
            console.error("[EventWatcher] Catch-up error:", error);
        }
    }
    /**
     * Index events in a block range using getLogs.
     */
    async indexBlockRange(fromBlock, toBlock) {
        let count = 0;
        const eventDefs = buildSubscriptions();
        // Group by contract address to batch queries
        const byAddress = new Map();
        for (const def of eventDefs) {
            const key = def.contractAddress.toLowerCase();
            if (!byAddress.has(key))
                byAddress.set(key, []);
            byAddress.get(key).push({ subscription: def });
        }
        for (const [addr, defs] of byAddress) {
            try {
                const logs = await this.client.getLogs({
                    address: addr,
                    fromBlock,
                    toBlock,
                });
                for (const log of logs) {
                    // Try to match against our known events
                    for (const { subscription } of defs) {
                        const parsed = this.parseKnownLog(log, subscription);
                        if (parsed) {
                            this.pushEvent(parsed);
                            count++;
                            break;
                        }
                    }
                }
            }
            catch (error) {
                console.error(`[EventWatcher] Error fetching logs for ${addr}:`, error);
            }
        }
        return count;
    }
    /**
     * Parse a log against a known event subscription.
     */
    parseKnownLog(log, subscription) {
        // Use viem's decodeEventLog for proper decoding
        try {
            const eventAbiItem = parseAbiItem(subscription.eventAbi);
            const decoded = decodeEventLog({
                abi: [eventAbiItem],
                data: log.data,
                topics: log.topics,
            });
            return {
                eventName: subscription.name,
                contract: subscription.contractKey,
                address: log.address,
                blockNumber: log.blockNumber ?? 0n,
                transactionHash: log.transactionHash,
                logIndex: log.logIndex ?? 0,
                args: decoded.args,
                timestamp: Date.now(),
                id: `${log.transactionHash}-${log.logIndex}`,
            };
        }
        catch {
            // Event signature doesn't match, skip
            return null;
        }
    }
    /**
     * Push an event to the store and notify callbacks.
     */
    pushEvent(event) {
        // Deduplicate by id
        if (this.state.events.some((e) => e.id === event.id)) {
            return;
        }
        this.state.events.push(event);
        // Trim old events
        if (this.state.events.length > MAX_EVENTS) {
            this.state.events = this.state.events.slice(-MAX_EVENTS);
        }
        // Update last block
        if (event.blockNumber > this.state.lastBlock) {
            this.state.lastBlock = event.blockNumber;
        }
        // Notify specific callbacks
        const specificCallbacks = this.callbacks.get(event.eventName);
        if (specificCallbacks) {
            for (const cb of specificCallbacks) {
                try {
                    cb(event);
                }
                catch (error) {
                    console.error(`[EventWatcher] Callback error for ${event.eventName}:`, error);
                }
            }
        }
        // Notify global callbacks
        for (const cb of this.globalCallbacks) {
            try {
                cb(event);
            }
            catch (error) {
                console.error("[EventWatcher] Global callback error:", error);
            }
        }
    }
    /**
     * Start WebSocket watchers using viem's watchContractEvent.
     */
    async startWebSocketWatchers() {
        const eventDefs = buildSubscriptions();
        for (const def of eventDefs) {
            try {
                const eventAbiItem = parseAbiItem(def.eventAbi);
                const unwatch = this.client.watchContractEvent({
                    address: def.contractAddress,
                    abi: [eventAbiItem],
                    eventName: def.name,
                    onLogs: (logs) => {
                        this.reconnectAttempts = 0;
                        for (const log of logs) {
                            const event = {
                                eventName: def.name,
                                contract: def.contractKey,
                                address: log.address,
                                blockNumber: log.blockNumber,
                                transactionHash: log.transactionHash,
                                logIndex: log.logIndex,
                                args: log.args,
                                timestamp: Date.now(),
                                id: `${log.transactionHash}-${log.logIndex}`,
                            };
                            this.pushEvent(event);
                        }
                        this.saveState();
                    },
                    onError: (error) => {
                        console.error(`[EventWatcher] WebSocket error for ${def.name}:`, error.message);
                        this.handleDisconnect();
                    },
                });
                this.unwatchers.push(unwatch);
            }
            catch (error) {
                console.error(`[EventWatcher] Failed to watch ${def.name}:`, error);
            }
        }
    }
    /**
     * Handle WebSocket disconnect with exponential backoff reconnection.
     */
    handleDisconnect() {
        if (!this.isRunning)
            return;
        this.stop();
        this.reconnectAttempts++;
        const delay = Math.min(RECONNECT_BASE_MS * Math.pow(2, this.reconnectAttempts - 1), RECONNECT_MAX_MS);
        console.error(`[EventWatcher] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})...`);
        setTimeout(async () => {
            if (this.isRunning)
                return;
            this.isRunning = true;
            await this.start();
        }, delay);
    }
    /**
     * Fallback HTTP polling when WebSocket is unavailable.
     */
    startPolling() {
        this.pollTimer = setInterval(async () => {
            if (!this.isRunning)
                return;
            try {
                const currentBlock = await this.client.getBlockNumber();
                if (currentBlock <= this.state.lastBlock)
                    return;
                await this.indexBlockRange(this.state.lastBlock + 1n, currentBlock);
                this.saveState();
            }
            catch (error) {
                console.error("[EventWatcher] Poll error:", error);
            }
        }, POLL_FALLBACK_MS);
    }
}
// ============================================================
// Export singleton
// ============================================================
export const eventWatcher = new EventWatcher();
