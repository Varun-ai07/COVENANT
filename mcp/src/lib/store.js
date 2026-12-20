/**
 * Persistent store for MCP tools.
 * Uses SQLite (via better-sqlite3) for crash-safe storage.
 * Falls back to JSON files if SQLite is unavailable.
 */
import { readFileSync, writeFileSync, existsSync, mkdirSync, renameSync, unlinkSync } from "fs";
import { join } from "path";
import { homedir } from "os";
const DATA_DIR = join(homedir(), ".covenant-data");
function ensureDir() {
    if (!existsSync(DATA_DIR)) {
        mkdirSync(DATA_DIR, { recursive: true });
    }
}
// Try to load SQLite store
let sqliteStore = null;
/**
 * SQLite when it can actually open, JSON otherwise.
 *
 * Importing the module is not the test: a tree without a compiled
 * better-sqlite3 loads the module and then fails on every write, and every read
 * comes back empty. That is a store that looks fine and remembers nothing, so
 * the probe is a real open.
 */
try {
    const mod = require("./sqlite-store.js");
    sqliteStore = typeof mod.isAvailable === "function" && mod.isAvailable() ? mod : null;
}
catch {
    sqliteStore = null;
}
/**
 * Load a persisted store by name.
 */
export function loadStore(name, defaultValue) {
    if (sqliteStore) {
        return sqliteStore.loadStore(name, defaultValue);
    }
    // JSON fallback
    ensureDir();
    const filePath = join(DATA_DIR, `${name}.json`);
    if (!existsSync(filePath))
        return defaultValue;
    try {
        return JSON.parse(readFileSync(filePath, "utf-8"));
    }
    catch {
        return defaultValue;
    }
}
/**
 * Persist a store to disk atomically.
 */
export function saveStore(name, data) {
    if (sqliteStore) {
        sqliteStore.saveStore(name, data);
        return;
    }
    // JSON fallback with atomic write
    ensureDir();
    const filePath = join(DATA_DIR, `${name}.json`);
    const tmpPath = `${filePath}.tmp.${Date.now()}`;
    try {
        writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf-8");
        renameSync(tmpPath, filePath);
    }
    catch (e) {
        try {
            unlinkSync(tmpPath);
        }
        catch { }
        throw e;
    }
}
