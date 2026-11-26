/**
 * logger.js
 * Structured, levelled logging helper.
 * Writes JSON lines to stdout (and optionally a log file).
 * All other modules import from here — never use console.log directly.
 */

import fs from "fs";
import path from "path";

// ─── Config ──────────────────────────────────────────────────────────────────

const LEVELS = { debug: 0, info: 1, warn: 2, error: 3 };
const currentLevel = LEVELS[process.env.LOG_LEVEL ?? "info"] ?? LEVELS.info;

// Optional shared file sink
let fileSink = null;
if (process.env.LOG_TO_FILE === "true" && process.env.LOG_FILE) {
  const logPath = path.resolve(process.env.LOG_FILE);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fileSink = fs.createWriteStream(logPath, { flags: "a" });
}

// Per-account sinks — keyed by account id (e.g. "mbz", "bb")
// Activated when MBZ_LOG_FILE / BB_LOG_FILE env vars are set
const accountSinks = {};
for (const prefix of ["MBZ", "BB"]) {
  const envKey = `${prefix}_LOG_FILE`;
  if (process.env[envKey]) {
    const logPath = path.resolve(process.env[envKey]);
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    accountSinks[prefix.toLowerCase()] = fs.createWriteStream(logPath, { flags: "a" });
  }
}

// Regex to extract account id from bracketed module tags like [app:mbz], [imapClient:bb]
const ACCOUNT_TAG_RE = /\[(?:app|imapClient|extractionRouter|googleSheetsService|errorLogService|uploadServer):(\w+)\]/;

// ─── Core writer ─────────────────────────────────────────────────────────────

/**
 * @param {"debug"|"info"|"warn"|"error"} level
 * @param {string} message
 * @param {Record<string, unknown>} [meta]
 */
function write(level, message, meta = {}) {
  if ((LEVELS[level] ?? 0) < currentLevel) return;

  const entry = JSON.stringify({
    ts: new Intl.DateTimeFormat("en-CA", {
          timeZone:  "Asia/Kolkata",
          year:      "numeric",
          month:     "2-digit",
          day:       "2-digit",
          hour:      "2-digit",
          minute:    "2-digit",
          second:    "2-digit",
          hour12:    false,
        }).format(new Date()).replace(",", "") + " IST",
    level,
    message,
    ...meta,
  });

  const stream = level === "error" ? process.stderr : process.stdout;
  stream.write(entry + "\n");

  if (fileSink) fileSink.write(entry + "\n");

  // Route to the matching per-account log file if message carries an account tag
  const accountMatch = message.match(ACCOUNT_TAG_RE);
  if (accountMatch) {
    const sink = accountSinks[accountMatch[1]];
    if (sink) sink.write(entry + "\n");
  }
}

// ─── Public API ──────────────────────────────────────────────────────────────

const logger = {
  /** @param {string} msg @param {object} [meta] */
  debug: (msg, meta) => write("debug", msg, meta),
  /** @param {string} msg @param {object} [meta] */
  info:  (msg, meta) => write("info",  msg, meta),
  /** @param {string} msg @param {object} [meta] */
  warn:  (msg, meta) => write("warn",  msg, meta),
  /**
   * @param {string} msg
   * @param {Error|unknown} [err]
   * @param {object} [meta]
   */
  error: (msg, err, meta = {}) => {
    const errMeta =
      err instanceof Error
        ? { error: err.message, stack: err.stack, ...meta }
        : { error: String(err ?? ""), ...meta };
    write("error", msg, errMeta);
  },
};

export default logger;