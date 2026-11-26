/**
 * imapClient.js
 * Monitors an IMAP mailbox and emits invoice attachments.
 *
 * Public interface
 * ─────────────────
 *   createWatcher(config) → { startWatching(onAttachment), stopWatching() }
 *
 * AccountConfig shape
 * ───────────────────
 *   id                  — short identifier for log prefixes, e.g. "mbz"
 *   imapUser            — email address, e.g. "invoices@example.com"
 *   imapHost            — "imap.gmail.com"
 *   imapPort            — 993
 *   imapTls             — true
 *   imapMailbox         — "INBOX"
 *   imapPollMs          — poll interval in ms, e.g. 30000
 *   gmailClientId       — Google OAuth2 client ID
 *   gmailClientSecret   — Google OAuth2 client secret
 *   gmailRefreshToken   — Google OAuth2 refresh token
 *   spreadsheetId       — target Google Spreadsheet ID for this account
 *
 * Callback signature
 * ──────────────────
 *   onAttachment({ uid, filename, mimeType, buffer, emailDate, spreadsheetId }) → Promise<void>
 *
 * Architecture
 * ────────────
 *   - Each createWatcher() call returns an independent watcher with its own state
 *   - Fresh Imap connection created per poll cycle (no long-lived connection)
 *   - Cycle overlap guard: if previous cycle is still running, skip tick
 *   - markSeen is called AFTER onAttachment succeeds (conservative / at-least-once)
 *   - FATAL errors (AUTH, mailbox not found) call process.exit(1)
 *   - All other errors are logged and the cycle continues or is skipped
 */

import Imap from "imap";
import { simpleParser } from "mailparser";
import { google } from "googleapis";
import logger from "./logger.js";
import { logInvoiceError } from "./errorLogService.js";

// ─── Types (JSDoc) ───────────────────────────────────────────────────────────

/**
 * @typedef {Object} Attachment
 * @property {number}    uid            - IMAP UID of the parent message
 * @property {string}    filename       - Original filename from the email
 * @property {string}    mimeType       - e.g. "application/pdf" or "image/png"
 * @property {Buffer}    buffer         - Raw file bytes
 * @property {Date|null} emailDate      - Email Date header (INTERNALDATE approximation)
 * @property {string}    spreadsheetId  - Target Google Spreadsheet ID for this account
 */

/**
 * @callback AttachmentCallback
 * @param {Attachment} attachment
 * @returns {Promise<void>}
 */

/**
 * @typedef {Object} AccountConfig
 * @property {string}  id
 * @property {string}  imapUser
 * @property {string}  imapHost
 * @property {number}  imapPort
 * @property {boolean} imapTls
 * @property {string}  imapMailbox
 * @property {number}  imapPollMs
 * @property {string}  gmailClientId
 * @property {string}  gmailClientSecret
 * @property {string}  gmailRefreshToken
 * @property {string}  spreadsheetId
 */

// ─── Allowed MIME types ───────────────────────────────────────────────────────

const ALLOWED_MIME_TYPES = new Set([
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
]);

// ─── Low-level IMAP promise wrappers ─────────────────────────────────────────

/**
 * Connect an Imap instance and wait for the 'ready' event.
 * @param {Imap} imap
 * @returns {Promise<void>}
 */
function connectImap(imap) {
  return new Promise((resolve, reject) => {
    imap.once("ready", resolve);
    imap.once("error", reject);
    imap.once("end",   () => reject(new Error("IMAP connection ended before ready")));
    imap.connect();
  });
}

/**
 * Open a mailbox and search for UNSEEN message UIDs.
 * @param {Imap}   imap
 * @param {string} mailbox
 * @returns {Promise<number[]>}
 */
function fetchUnseenUids(imap, mailbox) {
  return new Promise((resolve, reject) => {
    imap.openBox(mailbox, false, (openErr) => {
      if (openErr) {
        if (/no such mailbox|doesn't exist|not found/i.test(openErr.message)) {
          logger.error("[imapClient] configured mailbox does not exist", openErr, { mailbox });
          process.exit(1);
        }
        return reject(openErr);
      }

      imap.search(["UNSEEN"], (searchErr, uids) => {
        if (searchErr) return reject(searchErr);
        resolve(uids ?? []);
      });
    });
  });
}

/**
 * Fetch a single message by UID and parse it with mailparser.
 * @param {Imap}   imap
 * @param {number} uid
 * @returns {Promise<import("mailparser").ParsedMail>}
 */
function fetchMessage(imap, uid) {
  return new Promise((resolve, reject) => {
    let resolved = false;

    const f = imap.fetch(uid, { bodies: "", struct: true });

    f.once("error", (err) => {
      if (!resolved) { resolved = true; reject(err); }
    });

    f.on("message", (msg) => {
      msg.once("error", (err) => {
        if (!resolved) { resolved = true; reject(err); }
      });

      msg.on("body", (stream) => {
        simpleParser(stream, (parseErr, parsed) => {
          if (parseErr) {
            if (!resolved) { resolved = true; reject(parseErr); }
          } else {
            if (!resolved) { resolved = true; resolve(parsed); }
          }
        });
      });
    });

    f.once("end", () => {
      // no-op: resolved via body handler above, or uid produced no message event
    });
  });
}

/**
 * Extract PDF/image attachments from a parsed mail object.
 * @param {import("mailparser").ParsedMail} parsed
 * @param {number} uid
 * @param {string} spreadsheetId
 * @returns {Attachment[]}
 */
function extractAttachments(parsed, uid, spreadsheetId) {
  if (!Array.isArray(parsed?.attachments) || parsed.attachments.length === 0) {
    return [];
  }

  const results = [];

  for (const att of parsed.attachments) {
    const mimeType = att.contentType?.toLowerCase() ?? "";

    if (!ALLOWED_MIME_TYPES.has(mimeType)) {
      logger.debug("[imapClient] skipping attachment (unsupported type)", {
        uid, filename: att.filename, mimeType,
      });
      continue;
    }

    if (!att.content || att.content.length === 0) {
      logger.warn("[imapClient] attachment has empty content, skipping", {
        uid, filename: att.filename, mimeType,
      });
      continue;
    }

    const ext      = mimeType.split("/")[1] ?? "bin";
    const filename = att.filename ?? `attachment-${uid}.${ext}`;

    results.push({
      uid,
      filename,
      mimeType,
      buffer:        att.content,
      emailDate:     parsed.date ?? null,
      spreadsheetId,
    });
  }

  return results;
}

/**
 * Mark a message as SEEN. Failures are logged but do NOT throw.
 * @param {Imap}   imap
 * @param {number} uid
 * @returns {Promise<void>}
 */
function markSeen(imap, uid) {
  return new Promise((resolve) => {
    imap.addFlags(uid, "\\Seen", (err) => {
      if (err) {
        logger.warn("[imapClient] markSeen failed (will retry on next poll)", {
          uid, error: err.message,
        });
      }
      resolve();
    });
  });
}

/**
 * Gracefully close an IMAP connection with a 5-second safety timeout.
 * @param {Imap} imap
 * @returns {Promise<void>}
 */
function disconnectImap(imap) {
  return new Promise((resolve) => {
    const done = () => resolve();
    imap.once("end",   done);
    imap.once("close", done);
    const safety = setTimeout(done, 5_000);
    imap.end();
    imap.once("end",   () => clearTimeout(safety));
    imap.once("close", () => clearTimeout(safety));
  });
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Create an independent IMAP watcher for a single account.
 * All state (timer, token cache, cycle guard) is enclosed in the returned object.
 *
 * @param {AccountConfig} config
 * @returns {{ startWatching(onAttachment: AttachmentCallback): Promise<void>, stopWatching(): void }}
 */
export function createWatcher(config) {
  const tag = `[imapClient:${config.id}]`;

  // ── Per-watcher state ──────────────────────────────────────────────────────
  /** @type {NodeJS.Timeout|null} */
  let pollTimer     = null;
  let running       = false;
  let cycleRunning  = false;
  let _cachedToken    = null;
  let _tokenExpiresAt = 0;

  // ── OAuth2 token cache ─────────────────────────────────────────────────────

  async function getXOAuth2Token() {
    const now = Date.now();
    if (_cachedToken && now < _tokenExpiresAt) return _cachedToken;

    const oauth2 = new google.auth.OAuth2(
      config.gmailClientId,
      config.gmailClientSecret,
    );
    oauth2.setCredentials({ refresh_token: config.gmailRefreshToken });

    const { token, res } = await oauth2.getAccessToken();
    if (!token) throw new Error("OAuth2 token refresh returned no token");

    const expiryMs  = res?.data?.expires_in ? res.data.expires_in * 1000 : 3600_000;
    _tokenExpiresAt = now + expiryMs - 5 * 60 * 1000;
    _cachedToken    = Buffer.from(
      `user=${config.imapUser}\x01auth=Bearer ${token}\x01\x01`
    ).toString("base64");

    return _cachedToken;
  }

  async function buildImapConfig() {
    return {
      user:        config.imapUser,
      xoauth2:     await getXOAuth2Token(),
      host:        config.imapHost,
      port:        config.imapPort,
      tls:         config.imapTls,
      tlsOptions:  { rejectUnauthorized: false },
      authTimeout: 10_000,
      connTimeout: 15_000,
    };
  }

  // ── Poll cycle ─────────────────────────────────────────────────────────────

  async function runPollCycle(onAttachment) {
    const imap = new Imap(await buildImapConfig());

    let midCycleError = null;
    imap.on("error", (err) => { midCycleError = err; });

    // ── Connect ──────────────────────────────────────────────────────────────
    try {
      await connectImap(imap);
    } catch (err) {
      const msg = /** @type {any} */ (err)?.message ?? "";
      const isAuthError = /auth|credentials|login|password|user/i.test(msg) && !/timed?\s*out/i.test(msg);
      if (isAuthError) {
        logger.error(`${tag} IMAP authentication failed — exiting`, err);
        process.exit(1);
      }
      logger.warn(`${tag} IMAP connection failed, will retry next cycle`, { error: msg });
      return;
    }

    // ── Fetch UNSEEN UIDs ─────────────────────────────────────────────────────
    let uids;
    try {
      uids = await fetchUnseenUids(imap, config.imapMailbox);
    } catch (err) {
      logger.error(`${tag} fetchUnseenUids failed`, err);
      await disconnectImap(imap);
      return;
    }

    if (uids.length === 0) {
      logger.debug(`${tag} no unseen messages`);
      await disconnectImap(imap);
      return;
    }

    logger.info(`${tag} found unseen messages`, { count: uids.length });

    // ── Process each UID ─────────────────────────────────────────────────────
    for (const uid of uids) {
      if (midCycleError) {
        logger.warn(`${tag} mid-cycle IMAP error, aborting remaining UIDs`, {
          error: midCycleError.message, remainingUids: uids.length,
        });
        await logInvoiceError({
          emailDate: null, supplierName: null, invoiceNumber: null,
          attachmentName: "N/A",
          errorType:   "IMAP_FETCH_FAILED",
          errorDetail: midCycleError,
          spreadsheetId: config.spreadsheetId,
        });
        break;
      }

      let parsed;
      try {
        parsed = await fetchMessage(imap, uid);
      } catch (err) {
        logger.error(`${tag} fetchMessage failed, skipping uid`, err, { uid });
        await logInvoiceError({
          emailDate: null, supplierName: null, invoiceNumber: null,
          attachmentName: `uid-${uid}`,
          errorType:   "IMAP_FETCH_FAILED",
          errorDetail: err,
          spreadsheetId: config.spreadsheetId,
        });
        continue;
      }

      if (!parsed) {
        logger.warn(`${tag} empty parse result, skipping uid`, { uid });
        continue;
      }

      const attachments = extractAttachments(parsed, uid, config.spreadsheetId);

      if (attachments.length === 0) {
        logger.debug(`${tag} no supported attachments in message`, { uid });
        await markSeen(imap, uid);
        continue;
      }

      logger.info(`${tag} processing attachments`, {
        uid,
        count: attachments.length,
        filenames: attachments.map((a) => a.filename),
      });

      let allSucceeded = true;
      for (let i = 0; i < attachments.length; i++) {
        const att = attachments[i];
        att.attachmentIndex  = i;
        att.totalAttachments = attachments.length;
        try {
          await onAttachment(att);
        } catch (err) {
          allSucceeded = false;
          logger.error(`${tag} onAttachment handler failed`, err, {
            uid, filename: att.filename,
          });
        }
      }

      if (allSucceeded) {
        await markSeen(imap, uid);
      } else {
        logger.warn(`${tag} one or more attachments failed — message left UNSEEN for retry`, { uid });
      }
    }

    await disconnectImap(imap);
    logger.debug(`${tag} poll cycle complete`);
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  return {
    /**
     * Start the continuous IMAP watcher. Runs until stopWatching() is called.
     * @param {AttachmentCallback} onAttachment
     * @returns {Promise<void>}
     */
    async startWatching(onAttachment) {
      if (running) {
        logger.warn(`${tag} startWatching called while already running`);
        return;
      }
      running = true;
      logger.info(`${tag} starting watcher`, { intervalMs: config.imapPollMs, user: config.imapUser });

      const tick = async () => {
        if (!running) return;
        if (cycleRunning) {
          logger.warn(`${tag} previous cycle still running — skipping this tick`);
          return;
        }
        cycleRunning = true;
        const CYCLE_TIMEOUT_MS = 120_000; // 2 min max — prevents stuck IMAP connections
        const timeoutErr = new Promise((_, reject) =>
          setTimeout(() => reject(new Error("Poll cycle timed out after 120s")), CYCLE_TIMEOUT_MS)
        );
        try {
          await Promise.race([runPollCycle(onAttachment), timeoutErr]);
        } catch (err) {
          logger.error(`${tag} unhandled error in poll cycle`, err);
        } finally {
          cycleRunning = false;
        }
      };

      await tick();
      pollTimer = setInterval(tick, config.imapPollMs);
    },

    /**
     * Gracefully stop the watcher. Any in-flight cycle completes naturally.
     */
    stopWatching() {
      running = false;
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      logger.info(`${tag} watcher stopped`);
    },
  };
}
