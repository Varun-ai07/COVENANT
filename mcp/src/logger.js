/**
 * Secure logging utility for COVENANT MCP Server.
 * Provides structured logging without leaking sensitive information.
 */
import pino from "pino";
// Redact sensitive fields from logs
const redact = {
    paths: ["privateKey", "secret", "password", "token", "authorization", "auth"],
    redact: "*".repeat(8),
};
// Create logger instance — write to stderr so stdout stays clean for MCP JSON-RPC
export const pinoLogger = pino({
    level: process.env.LOG_LEVEL || "info",
    redact,
}, pino.destination(2) // fd 2 = stderr
);
// Export logger methods
export const info = (msg, obj) => {
    pinoLogger.info(obj ? { msg, ...obj } : msg);
};
export const error = (msg, obj) => {
    pinoLogger.error(obj ? { msg, ...obj } : msg);
};
export const warn = (msg, obj) => {
    pinoLogger.warn(obj ? { msg, ...obj } : msg);
};
export const debug = (msg, obj) => {
    if (process.env.LOG_LEVEL === "debug") {
        pinoLogger.debug(obj ? { msg, ...obj } : msg);
    }
};
