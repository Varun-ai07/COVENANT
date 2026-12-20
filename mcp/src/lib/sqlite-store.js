/**
 * SQLite-backed persistent store for MCP tools.
 *
 * Uses better-sqlite3 with WAL mode for:
 * - Crash-safe atomic writes
 * - Concurrent read safety
 * - Better performance on large datasets
 * - Automatic recovery
 */
import Database from "better-sqlite3";
import { join } from "path";
import { existsSync, mkdirSync } from "fs";
import { homedir } from "os";
const DATA_DIR = join(homedir(), ".covenant-data");
const DB_PATH = join(DATA_DIR, "covenant.db");
let db = null;
function getDb() {
    if (!db) {
        if (!existsSync(DATA_DIR)) {
            mkdirSync(DATA_DIR, { recursive: true });
        }
        db = new Database(DB_PATH);
        db.pragma("journal_mode = WAL");
        db.pragma("busy_timeout = 5000");
        db.exec(`
      CREATE TABLE IF NOT EXISTS kv (
        store TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (store, key)
      )
    `);
    }
    return db;
}
/**
 * True when the native binding loads and the database opens.
 *
 * The module can import cleanly while its compiled binding is missing, which is
 * the normal state of a fresh clone. Reads then silently return the default and
 * writes throw, so a caller that trusts the import gets an empty store that
 * never persists anything. store.ts asks this instead of trusting the import.
 */
export function isAvailable() {
    try {
        getDb();
        return true;
    }
    catch {
        return false;
    }
}
/**
 * Load a value from the store. Returns defaultValue if not found.
 */
export function loadStore(name, defaultValue) {
    try {
        const d = getDb();
        const row = d.prepare("SELECT value FROM kv WHERE store = ? AND key = ?").get(name, "_data_");
        if (!row)
            return defaultValue;
        return JSON.parse(row.value);
    }
    catch {
        return defaultValue;
    }
}
/**
 * Save a value to the store atomically.
 */
export function saveStore(name, data) {
    const d = getDb();
    d.prepare("INSERT OR REPLACE INTO kv (store, key, value) VALUES (?, ?, ?)")
        .run(name, "_data_", JSON.stringify(data));
}
/**
 * Close the database connection.
 */
export function closeStore() {
    if (db) {
        db.close();
        db = null;
    }
}
// Graceful shutdown
process.on("exit", closeStore);
process.on("SIGINT", () => { closeStore(); process.exit(0); });
process.on("SIGTERM", () => { closeStore(); process.exit(0); });
