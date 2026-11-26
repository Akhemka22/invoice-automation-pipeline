/**
 * app.js  —  Purchase Ingestion Engine · Entry Point
 *
 * Orchestration flow
 * ──────────────────
 *   1. Load .env
 *   2. Validate required environment variables
 *   3. Build AccountConfig for each account (MBZ, BB)
 *   4. Start an independent IMAP watcher per account (run in parallel)
 *   5. For each incoming attachment:
 *        a. routeAttachment(attachment)  → InvoiceResult | null
 *        b. appendInvoice(result, ...)   → rows added to this account's Google Sheet
 *   6. Keep the process alive; never crash on a single bad invoice
 *
 * Multi-account design
 * ────────────────────
 *   - Each account has its own IMAP watcher (createWatcher), pendingByUid Map,
 *     and appendTail promise chain — completely isolated from each other.
 *   - spreadsheetId is injected into every attachment before it reaches
 *     routeAttachment, so errors are logged to the correct Error sheet.
 */

import fs from "fs";
import "dotenv/config";
import pLimit from "p-limit";
import logger from "./logger.js";
import { createWatcher } from "./imapClient.js";
import { routeAttachment } from "./extractionRouter.js";
import { appendInvoice } from "./googleSheetsService.js";
import { logInvoiceError } from "./errorLogService.js";

// ─── Worker pool ──────────────────────────────────────────────────────────────

// Shared AI concurrency limit across all accounts
const AI_CONCURRENCY = parseInt(process.env.WORKER_CONCURRENCY ?? "5", 10);
const limit = pLimit(AI_CONCURRENCY);

// ─── Required env vars ───────────────────────────────────────────────────────

const ALL_ACCOUNT_PREFIXES = ["MBZ", "BB"];

// Only activate accounts whose credentials are fully filled in (not FILL_IN placeholders)
// and that are listed in ACTIVE_ACCOUNTS (if set, e.g. "MBZ" or "MBZ,BB").
const ACCOUNT_PREFIXES = ALL_ACCOUNT_PREFIXES.filter((p) => {
  const activeList = process.env.ACTIVE_ACCOUNTS;
  if (activeList) {
    const allowed = activeList.split(",").map(s => s.trim().toUpperCase());
    if (!allowed.includes(p)) return false;
  }
  const keys = [`${p}_GMAIL_CLIENT_ID`, `${p}_GMAIL_REFRESH_TOKEN`, `${p}_GOOGLE_SPREADSHEET_ID`];
  return keys.every((k) => process.env[k] && process.env[k] !== "FILL_IN");
});

const REQUIRED_ENV = [
  // Shared
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GOOGLE_SERVICE_ACCOUNT_JSON",
  // Per-account
  ...ACCOUNT_PREFIXES.flatMap((p) => [
    `${p}_IMAP_USER`,
    `${p}_GMAIL_CLIENT_ID`,
    `${p}_GMAIL_CLIENT_SECRET`,
    `${p}_GMAIL_REFRESH_TOKEN`,
    `${p}_GOOGLE_SPREADSHEET_ID`,
  ]),
];

function validateEnv() {
  const missing = REQUIRED_ENV.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    logger.error("Missing required environment variables", null, { missing });
    process.exit(1);
  }
}

// ─── Account config builder ───────────────────────────────────────────────────

/**
 * Build an AccountConfig from prefixed env vars and shared settings.
 * @param {"MBZ"|"BB"} prefix
 * @returns {import("./imapClient.js").AccountConfig}
 */
function buildAccountConfig(prefix) {
  return {
    id:                prefix.toLowerCase(),
    imapUser:          process.env[`${prefix}_IMAP_USER`],
    imapHost:          process.env.IMAP_HOST    ?? "imap.gmail.com",
    imapPort:          Number(process.env.IMAP_PORT ?? 993),
    imapTls:           process.env.IMAP_TLS !== "false",
    imapMailbox:       process.env.IMAP_MAILBOX ?? "INBOX",
    imapPollMs:        Number(process.env.IMAP_POLL_INTERVAL_MS ?? 30_000),
    gmailClientId:     process.env[`${prefix}_GMAIL_CLIENT_ID`],
    gmailClientSecret: process.env[`${prefix}_GMAIL_CLIENT_SECRET`],
    gmailRefreshToken: process.env[`${prefix}_GMAIL_REFRESH_TOKEN`],
    spreadsheetId:     process.env[`${prefix}_GOOGLE_SPREADSHEET_ID`],
  };
}

// ─── Per-account runtime ──────────────────────────────────────────────────────

/**
 * Create isolated runtime state for one account:
 *   - own pendingByUid bucket-drain Map
 *   - own serialized append Promise chain
 *   - own IMAP watcher
 *
 * @param {import("./imapClient.js").AccountConfig} account
 * @returns {{ watcher: ReturnType<import("./imapClient.js").createWatcher>, handleAttachment: Function }}
 */
function createAccountRuntime(account) {
  const tag = `[app:${account.id}]`;

  // Each account drains its own UIDs independently
  const pendingByUid = new Map();

  // FIFO append serializer — one Sheets write at a time per account
  let appendTail = Promise.resolve();
  function serializeAppend(fn) {
    appendTail = appendTail
      .then(fn)
      .catch((err) => logger.error(`${tag} serialized append failed`, err));
  }

  function touchHeartbeat() {
    const hbFile = process.env.HEARTBEAT_FILE;
    if (!hbFile) return;
    try {
      const now = new Date();
      fs.utimesSync(hbFile, now, now);
    } catch {
      try { fs.writeFileSync(hbFile, String(Date.now()), "utf8"); } catch { /* ignore */ }
    }
  }

  /**
   * Called once per attachment delivered by the IMAP watcher.
   * Injects spreadsheetId, runs AI extraction, then drains to Sheets in order.
   */
  async function handleAttachment(attachment) {
    const { uid, filename } = attachment;
    const idx   = attachment.attachmentIndex  ?? 0;
    const total = attachment.totalAttachments ?? 1;

    // Inject account spreadsheet target before extraction (flows to logInvoiceError)
    attachment.spreadsheetId = account.spreadsheetId;

    if (!pendingByUid.has(uid)) {
      pendingByUid.set(uid, { total, slots: new Array(total).fill(null), drained: false });
    }
    const bucket = pendingByUid.get(uid);

    limit(async () => {
      let slot = { invoiceResult: null, attachment };
      try {
        logger.info(`${tag} processing attachment`, { uid, filename });

        const invoiceResult = await routeAttachment(attachment);

        if (invoiceResult === null) {
          logger.warn(`${tag} invoice parsing returned no result — skipping append`, { uid, filename });
        } else if (invoiceResult.hasMismatch) {
          logger.warn(`${tag} invoice has column mismatch — logged to Error sheet, skipping main sheet`, { uid, filename });
        } else {
          logger.info(`${tag} invoice parsed — queuing sheet append`, {
            uid, filename,
            invoice_number: invoiceResult.invoice_number,
            vendor_name:    invoiceResult.vendor_name,
            rows:           invoiceResult.line_items.length,
          });
          slot.invoiceResult = invoiceResult;
        }
      } catch (err) {
        logger.error(`${tag} failed to process attachment`, err, { uid, filename });
      }

      bucket.slots[idx] = slot;

      // When every attachment for this email is done, drain in original order
      const allFilled = bucket.slots.every(s => s !== null);
      if (allFilled && !bucket.drained) {
        bucket.drained = true;
        pendingByUid.delete(uid);

        serializeAppend(async () => {
          for (const s of bucket.slots) {
            if (s.invoiceResult) {
              await appendInvoice(
                s.invoiceResult,
                s.attachment.filename,
                s.attachment.emailDate ?? null,
                account.spreadsheetId,
              );
              logger.info(`${tag} invoice appended to sheet`, {
                uid, filename: s.attachment.filename,
              });
              touchHeartbeat();
            }
          }
        });
      }
    });
  }

  return { watcher: createWatcher(account), handleAttachment };
}

// ─── Graceful shutdown ───────────────────────────────────────────────────────

/**
 * @param {Array<ReturnType<typeof createWatcher>>} watchers
 */
function setupShutdownHandlers(watchers) {
  const shutdown = (signal) => {
    logger.info(`[app] received ${signal}, shutting down gracefully`);
    watchers.forEach(w => w.stopWatching());
    process.exit(0);
  };

  process.on("SIGINT",  () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));

  process.on("unhandledRejection", (reason) => {
    logger.error("[app] unhandledRejection — worker staying alive", reason);
  });
}

// ─── Main ────────────────────────────────────────────────────────────────────

async function main() {
  logger.info("[app] Purchase Ingestion Engine starting", {
    node:     process.version,
    pid:      process.pid,
    env:      process.env.NODE_ENV ?? "production",
    accounts: ACCOUNT_PREFIXES.map(p => p.toLowerCase()),
  });

  validateEnv();

  const runtimes = ACCOUNT_PREFIXES.map(p => createAccountRuntime(buildAccountConfig(p)));

  setupShutdownHandlers(runtimes.map(r => r.watcher));

  logger.info("[app] environment validated — starting IMAP watchers for all accounts");

  // Both watchers run their first poll cycle in parallel, then each runs on its own interval
  // startWatching() returns after the first poll cycle completes and the interval is set.
  // The process stays alive while the setInterval loops run.
  await Promise.all(
    runtimes.map(r => r.watcher.startWatching(r.handleAttachment))
  );

  logger.info("[app] initial poll cycles complete — watchers running on interval");
}

main().catch((err) => {
  logger.error("[app] fatal startup error", err);
  process.exit(1);
});
