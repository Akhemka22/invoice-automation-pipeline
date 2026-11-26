/**
 * uploadServer.js  —  Web upload alternative to email ingestion
 *
 * Accepts invoice images/PDFs via HTTP multipart upload and runs them
 * through the exact same pipeline as email attachments:
 *   multer → routeAttachment() → appendInvoice()
 *
 * Every step after file receipt is identical to the email path.
 */

import "dotenv/config";
import express  from "express";
import multer   from "multer";
import path     from "path";
import { fileURLToPath } from "url";
import { dirname }       from "path";
import pLimit            from "p-limit";
import logger            from "./logger.js";
import { routeAttachment } from "./extractionRouter.js";
import { appendInvoice }   from "./googleSheetsService.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Config ───────────────────────────────────────────────────────────────────

const PORT     = Number(process.env.UPLOAD_PORT     ?? 3001);
const PASSWORD = process.env.UPLOAD_PASSWORD ?? "";
const MAX_BYTES = Number(process.env.MAX_ATTACHMENT_BYTES ?? 20 * 1024 * 1024);
const MAX_FILES = 20;

// Per-account spreadsheet routing
const ACCOUNT_CONFIGS = {
  mbz: { spreadsheetId: process.env.MBZ_GOOGLE_SPREADSHEET_ID },
  bb:  { spreadsheetId: process.env.BB_GOOGLE_SPREADSHEET_ID  },
};

const AI_CONCURRENCY = parseInt(process.env.WORKER_CONCURRENCY ?? "5", 10);
const limit = pLimit(AI_CONCURRENCY);

// ─── Multer ───────────────────────────────────────────────────────────────────

const ACCEPTED_MIME = new Set([
  "image/jpeg", "image/jpg", "image/png", "image/webp",
  "image/heic", "image/heif", "application/pdf",
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits:  { fileSize: MAX_BYTES, files: MAX_FILES },
  fileFilter(_req, file, cb) {
    const ok = ACCEPTED_MIME.has(file.mimetype) ||
               /\.(jpe?g|png|webp|heic|heif|pdf)$/i.test(file.originalname);
    cb(null, ok);
  },
});

// ─── App ──────────────────────────────────────────────────────────────────────

const app = express();

// CORS — allow requests from any origin (file://, subdomains, etc.)
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin",  "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "x-upload-password, content-type");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

// Serve the upload UI
app.use(express.static(path.join(__dirname, "..", "public")));

// ── Password middleware ────────────────────────────────────────────────────────
function checkPassword(req, res, next) {
  if (!PASSWORD) return next(); // no password set → open access
  const supplied = req.headers["x-upload-password"] ?? req.query.password ?? "";
  if (supplied === PASSWORD) return next();
  return res.status(401).json({ error: "Invalid password" });
}

// ── POST /api/upload ──────────────────────────────────────────────────────────
app.post(
  "/api/upload",
  checkPassword,
  upload.array("invoice", MAX_FILES),
  async (req, res) => {
  try {
    const files = req.files ?? [];

    if (files.length === 0) {
      return res.status(400).json({ error: "No valid files received" });
    }

    // Resolve account → spreadsheetId; default to mbz if unrecognised
    const accountKey    = ((req.body?.account ?? "mbz") + "").toLowerCase();
    const accountConfig = ACCOUNT_CONFIGS[accountKey] ?? ACCOUNT_CONFIGS.mbz;
    const { spreadsheetId } = accountConfig;

    logger.info("[uploadServer] received files", {
      count:   files.length,
      account: accountKey,
      filenames: files.map(f => f.originalname),
    });

    const results = [];
    const uid     = Date.now(); // shared uid for this upload batch

    // Process all files in parallel (up to AI_CONCURRENCY), then append in order
    const settled = await Promise.allSettled(
      files.map((file, i) =>
        limit(async () => {
          const attachment = {
            uid,
            filename:         file.originalname,
            mimeType:         file.mimetype,
            buffer:           file.buffer,
            emailDate:        new Date(),
            attachmentIndex:  i,
            totalAttachments: files.length,
            spreadsheetId,
          };

          logger.info("[uploadServer] processing file", {
            filename: file.originalname,
            mimeType: file.mimetype,
            bytes:    file.buffer.length,
          });

          const invoiceResult = await routeAttachment(attachment);
          return { index: i, filename: file.originalname, invoiceResult };
        })
      )
    );

    // Append in original file order (same as email bucket-drain pattern)
    let processed = 0;
    let errors    = 0;

    for (const outcome of settled.sort((a, b) => {
      const ai = a.status === "fulfilled" ? a.value.index : 0;
      const bi = b.status === "fulfilled" ? b.value.index : 0;
      return ai - bi;
    })) {
      if (outcome.status === "rejected") {
        errors++;
        logger.error("[uploadServer] file processing failed", outcome.reason);
        results.push({ filename: "unknown", status: "error", reason: String(outcome.reason) });
        continue;
      }

      const { filename, invoiceResult } = outcome.value;

      if (!invoiceResult) {
        errors++;
        results.push({ filename, status: "error", reason: "AI extraction returned no result" });
        continue;
      }

      if (invoiceResult.hasMismatch) {
        errors++;
        results.push({ filename, status: "error", reason: "Column count mismatch — logged to Error sheet" });
        continue;
      }

      try {
        await appendInvoice(invoiceResult, filename, new Date(), spreadsheetId);
        processed++;
        results.push({
          filename,
          status:        "ok",
          invoice_number: invoiceResult.invoice_number,
          vendor_name:    invoiceResult.vendor_name,
          rows:           invoiceResult.line_items.length,
        });
        logger.info("[uploadServer] invoice appended", {
          filename,
          invoice_number: invoiceResult.invoice_number,
          vendor_name:    invoiceResult.vendor_name,
          rows:           invoiceResult.line_items.length,
        });
      } catch (err) {
        errors++;
        logger.error("[uploadServer] sheet append failed", err, { filename });
        results.push({ filename, status: "error", reason: "Google Sheets write failed" });
      }
    }

    const status = errors === 0 ? 200 : processed === 0 ? 500 : 207;
    return res.status(status).json({ processed, errors, results });

  } catch (err) {
    logger.error("[uploadServer] unhandled error in upload route", err);
    if (!res.headersSent) {
      res.status(500).json({ error: "Server error — check logs", detail: String(err?.message ?? err) });
    }
  }
  }
);

// ── Global crash guards — keep server alive on unhandled errors ───────────────
process.on("uncaughtException",   (err) => logger.error("[uploadServer] uncaughtException",   err));
process.on("unhandledRejection",  (err) => logger.error("[uploadServer] unhandledRejection",  err));

// ── Start ─────────────────────────────────────────────────────────────────────
app.listen(PORT, () => {
  logger.info(`[uploadServer] listening on port ${PORT}`);
});

export default app;
