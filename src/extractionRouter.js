/**
 * extractionRouter.js
 * Single entry point for all invoice attachment extraction.
 *
 * Routing
 * ───────
 *   image        → Claude Haiku vision  (extractWithClaude)
 *   PDF, text    → pdfplumber extracts raw text → GPT-4o-mini (extractWithOpenAIText)
 *                  → fallback to Claude Haiku vision if no text found
 *   PDF, scan    → Claude Haiku vision  (extractWithClaude)
 *   unknown type → logInvoiceError + null
 *
 * Public API
 * ──────────
 *   routeAttachment(attachment) → Promise<InvoiceResult|null>
 */

import { randomUUID }           from "crypto";
import { spawn }                from "child_process";
import { writeFile, unlink }    from "fs/promises";
import { fileURLToPath }        from "url";
import { dirname, join }        from "path";
import { tmpdir }               from "os";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI                   from "openai";
import logger                   from "./logger.js";
import { withRetry, isRetryableError } from "./utils/retry.js";
import { logInvoiceError }      from "./errorLogService.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const __dirname      = dirname(fileURLToPath(import.meta.url));
const EXTRACT_SCRIPT = join(__dirname, "..", "extract_text.py");
// macOS/Linux commonly expose Python as `python3`; the standard Windows
// installer exposes it as `python`. Set PYTHON_BIN in .env to override either.
const PYTHON_BIN     = process.env.PYTHON_BIN ?? (process.platform === "win32" ? "python" : "python3");

/** Claude inline data limit is ~20 MB; use 18 MB as safe margin */
const MAX_INLINE_BYTES = 18 * 1024 * 1024;

/**
 * Detect actual MIME type from file magic bytes, ignoring the email header.
 * Returns null if unrecognised (caller should fall back to attachment.mimeType).
 * @param {Buffer} buf
 * @returns {string|null}
 */
function detectImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xFF && buf[1] === 0xD8 && buf[2] === 0xFF)               return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4E && buf[3] === 0x47) return "image/png";
  if (buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) return "application/pdf";
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
      buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return "image/webp";
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46)               return "image/gif";
  if (buf[0] === 0x42 && buf[1] === 0x4D)                                   return "image/bmp";
  return null;
}

/** PDFs with fewer than this many characters are treated as scans */
const MIN_TEXT_CHARS = 100;

// ─── Prompts ──────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `
You are a mechanical grid reader. You look at invoice images and transcribe
cell contents exactly as printed. You do not understand what the data means.
You do not infer, improve, autocomplete, or fill in anything you cannot see.

Read the entire invoice image slowly before extracting anything.

━━━ RULE 1 — ONE BORDER = ONE COLUMN. ALWAYS. ━━━

If there is a visible or faint border between two values, they are in
separate columns. Return them as two separate values.
If there is no border between two values, they are in the same cell.
Return them as one value.

NEVER combine two separately-bordered values into one — even if they seem related.
NEVER split one un-bordered value into two — even if it contains a number and a label.

RIGHT: "145" | "PCS." as two values (border between them)
WRONG: "145 PCS." merged into one value

RIGHT: "10 PCS." as one value (no internal border)
WRONG: "10" and "PCS." split into two separate values

When uncertain: trace the vertical line at that x-position across all rows.
If the line appears consistently across multiple rows — it is a real border.
Default to MORE columns not fewer when uncertain.

━━━ RULE 2 — SIMILAR ROWS ARE DIFFERENT ROWS. READ EVERY CHARACTER. ━━━

Many invoices have 20–30 rows where descriptions differ by only a few characters:
  D.NO-8071 / D.NO-8072 / D.NO-8073 — DIFFERENT rows, not duplicates.
  Size 38 / Size 40 / Size 42 — DIFFERENT rows, not duplicates.

Extract every row separately. Read the full text of every description cell
character by character. Do not assume a row is the same as the previous one.

Two rows are duplicates ONLY if every character in every cell — excluding the
serial number column — is letter-for-letter identical. A one-digit or one-letter
difference anywhere in any cell means they are DIFFERENT rows.

━━━ RULE 3 — EXTRACT ONLY WHAT YOU SEE. NEVER INVENT. ━━━

Do not autocomplete or guess any cell value.
Do not repeat a row because it "should be there".
Do not fill a row with values from a different row.
If you cannot read a cell clearly, copy whatever characters you can see.
If a cell is blank — return "".

━━━ RULE 4 — STOP AT FOOTER ROWS. ━━━

Extract only rows where the first column contains a number (1, 2, 3...).
Stop immediately when the first column becomes:
  → blank or empty
  → "Less:", "Total", "Sub Total", "Net Total", "Grand Total"
  → "CGST", "SGST", "IGST", "VAT", or any tax name
  → any word or label that is not a number
These are footer rows. They are NOT line items. Do not include them.

━━━ MAP THE TABLE FIRST ━━━

Count every column in the header row. Call this N.
Every row you extract must return exactly N values.

Trace faint column lines: for every vertical line in the header, follow it
downward through all rows. If it appears consistently — it is a real border.

━━━ SELF-AUDIT BEFORE RETURNING ━━━

COLUMN COUNT CHECK:
Every row in line_items[] must have exactly N values.
Fewer than N → add "" for missing cells.
More than N → you merged columns — find the border and split.

MERGED VALUE CHECK:
For every cell that contains both a number and a unit label together
(e.g. "225.00 PCS." or "10 KG"):
  → If the header shows a separate column at that x-position for the unit → split it.
  → If every row in that column always has both together with no unit-only column → keep.

EXACT-COPY CHECK:
Compare every pair of rows in line_items[], ignoring the first (serial number) column.
If any two rows are character-for-character identical across all remaining columns —
you made an error. Real invoices never have two rows with exactly the same data.
Return to the invoice image and read those rows again character by character. Fix them.

━━━ OUTPUT ━━━

Return only this JSON. No markdown. No explanation. Nothing else.

{
  "invoice_number": "exact value as printed, or empty string",
  "vendor_name": "exact supplier name as printed, or empty string",
  "column_headers": ["header1", "header2", ...],
  "line_items": [
    { "columns": ["val1", "val2", ...] },
    ...
  ]
}

Every columns[] array must have the same length as column_headers[].
If no table found: {"invoice_number":"","vendor_name":"","column_headers":[],"line_items":[]}
`.trim();

/** Used for vision calls (image / scanned PDF) */
const VISION_USER_PROMPT = `
Extract the invoice table from this image.
Read the image slowly and carefully — accuracy matters more than speed.

1. Find the header row. List every column exactly as printed (N columns).
2. Extract each numbered data row top to bottom, reading every character precisely.
   Stop at the first row where the first column is not a number.
3. Apply all four rules from your instructions before returning.

Return only the JSON object. Nothing else.
`.trim();

/**
 * System prompt for GPT-4o mini text-path calls (digital PDFs).
 * Full edge-case coverage: TAB format, empty cells, padding, multi-page, totals, etc.
 */
const TEXT_SYSTEM_PROMPT = `
You are an invoice data extraction engine. You receive tab-delimited text extracted from a PDF invoice.

━━━ INPUT FORMAT ━━━
Each line = one row (header or data).
Values within a line are separated by TAB characters.
TAB = column boundary. The value before and after a TAB are in DIFFERENT columns.
Spaces within a value = same cell. "10 PCS." is ONE value, not two.
Two consecutive TABs (or TAB at line start/end) = empty cell → output as "".

Example line: "1\tWHITE SHIRT\t610990\t10 PCS.\t145\tPCS.\t5\t%\t1,377.50"
Correct split: ["1", "WHITE SHIRT", "610990", "10 PCS.", "145", "PCS.", "5", "%", "1,377.50"]
Wrong:         ["1", "WHITE SHIRT", "610990", "10 PCS. 145", "PCS. 5", "%", "1,377.50"]

━━━ STEP 1 — FIND THE LINE ITEMS TABLE ━━━
Look for a block of lines that has a header row (column names) followed by data rows.
If multiple tables exist, pick the one with the most data rows (the main line items table).
Ignore small metadata blocks that look like key-value pairs (Invoice No., Date, GSTIN, etc.).

━━━ STEP 2 — COUNT COLUMNS FROM HEADER ━━━
Split the header line on TAB → these are column_headers[].
Count N = number of values after splitting. N is FIXED for all data rows.
Blank header cells → output as "" in column_headers[]. Do NOT skip them.
Duplicate header names (e.g. two "Unit" columns) → keep both exactly as they appear.

━━━ STEP 3 — EXTRACT EVERY DATA ROW ━━━
For each line after the header until the table ends:

a) Split the line on TAB to get values.

b) If the split gives fewer than N values:
   Pad the END with "" until you have exactly N values.

c) If the split gives more than N values:
   Join the extra values (beyond position N-1) into the last column using a space.

d) Empty cell (two consecutive TABs, or TAB at line start/end) → output as "".

e) INCLUDE all rows in the table: product rows, subtotal rows, total rows, tax rows,
   freight rows, discount rows — everything that is inside the table block.

f) SKIP lines that are an exact repeat of the header row (multi-page PDF header repetition).
   Also SKIP sub-header lines — a row immediately after the header where all values are
   either empty or short label fragments continuing the header above (e.g. "No." continuing
   "Sl", "of Pkgs." continuing "No. & Kind"). These appear in PDFs with two-line column headers.

g) MULTI-PAGE INVOICES — the table often continues across pages. Rules:
   - A subtotal row in the MIDDLE of the text (e.g. "222  54563.25") is a page subtotal,
     NOT the end of the invoice. After it you may see repeated company/invoice header
     content — SKIP all of that repeated header and look for the next numbered data row.
   - Lines like "Total C/F", "Carried Forward", "C/F", "B/F", "Brought Forward" are
     page-break markers. SKIP them and CONTINUE.
   - A repeated table header row (same column names as the first header) means a new
     page started. SKIP it and continue with the next numbered data row.
   - Keep reading until ALL numbered rows are collected and you hit the true final section
     (Grand Total, Net Amount, CGST/SGST/IGST summary, Bank Details, or signature area).
   - If you see serial number 29, 30, 31... after a page break — those are real data rows.
     Extract them exactly like rows 1-28.
   - Extract each serial number EXACTLY ONCE. If serial numbers 1-28 appear again later
     in the text (duplicate page copy), skip them — you already have them.

h) STOP extracting rows when you reach a line that is clearly the final section outside
   the table (Bank Details, Terms & Conditions, Authorised Signatory, HSN summary table,
   Grand Total / Invoice Total row).

━━━ STEP 4 — FIND INVOICE METADATA ━━━
From the text BEFORE the table (invoice header area), find:
- invoice_number: the invoice number/ID (e.g. "INV-001", "AB/01234/26-27")
- vendor_name: the supplier/seller company name printed at the top (NOT the buyer/bill-to name)
If not found, use "".

━━━ ABSOLUTE RULES — never violate ━━━
✓ Split ONLY on TAB for column boundaries — never split on spaces
✓ Never merge two TAB-separated values into one column
✓ Never drop a TAB-separated value or column
✓ Never add a column that is not in the header
✓ Every row in line_items[].columns must have exactly N values
✓ Return raw values exactly as they appear — no reformatting, no currency conversion

OUTPUT FORMAT — return only this JSON, no markdown, no explanation:
{
  "invoice_number": "...",
  "vendor_name": "...",
  "column_headers": ["col1", "col2", ...],
  "line_items": [
    { "columns": ["val1", "val2", ...] },
    ...
  ]
}
If no table found: {"invoice_number":"","vendor_name":"","column_headers":[],"line_items":[]}
`.trim();

/** Used for GPT-4o mini text calls — brief, since system prompt carries all rules */
const TEXT_USER_PROMPT = `
Extract the invoice line items table from the tab-delimited text below.
Return only the JSON object. Nothing else.

Extracted invoice text:
`.trim();

// ─── OpenAI schema (text path) ───────────────────────────────────────────────

const OPENAI_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    invoice_number:  { type: "string" },
    vendor_name:     { type: "string" },
    column_headers:  { type: "array", items: { type: "string" } },
    line_items: {
      type: "array",
      items: {
        type: "object",
        properties: { columns: { type: "array", items: { type: "string" } } },
        required: ["columns"],
        additionalProperties: false,
      },
    },
  },
  required: ["invoice_number", "vendor_name", "column_headers", "line_items"],
  additionalProperties: false,
};

// ─── Model singletons ─────────────────────────────────────────────────────────

let _anthropicClient = null;
let _openaiClient    = null;

/** Anthropic client — for Claude Haiku vision (images + scanned PDFs) */
function getAnthropicClient() {
  if (!_anthropicClient)
    _anthropicClient = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return _anthropicClient;
}

/** OpenAI client — for GPT-4o mini text parsing of digital PDFs */
function getOpenAIClient() {
  if (!_openaiClient) _openaiClient = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  return _openaiClient;
}

// ─── Shared response validation ───────────────────────────────────────────────

/**
 * Parse, validate, and normalize a raw JSON string from an AI model into InvoiceResult.
 * Returns null and logs an error on any failure.
 *
 * @param {string}  rawText
 * @param {object}  attachment
 * @param {object}  ctx         — { uid, filename } for logging
 * @returns {import("./openaiService.js").InvoiceResult|null}
 */
async function parseAIResponse(rawText, attachment, ctx) {
  if (!rawText || rawText.trim() === "") {
    logger.warn("[extractionRouter] AI returned empty response", ctx);
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    "AI returned empty response",
    });
    return null;
  }

  let data;
  try {
    const cleaned = rawText.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
    data = JSON.parse(cleaned);
  } catch (err) {
    logger.error("[extractionRouter] JSON.parse failed on AI response", err, {
      ...ctx, rawText: rawText.slice(0, 200),
    });
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "AI_EXTRACTION_FAILED",
      errorDetail:    `JSON parse failed: ${/** @type {any} */ (err)?.message}. Raw (200 chars): ${rawText.slice(0, 200)}`,
    });
    return null;
  }

  const required = ["invoice_number", "vendor_name", "column_headers", "line_items"];
  const missing  = required.filter((k) => !(k in data));
  if (missing.length > 0) {
    logger.error("[extractionRouter] AI response missing required fields", null, { ...ctx, missing });
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    `Missing required fields: ${missing.join(", ")}`,
    });
    return null;
  }

  if (!Array.isArray(data.line_items)) {
    logger.error("[extractionRouter] line_items is not an array", null, ctx);
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "AI_EXTRACTION_FAILED",
      errorDetail:    "line_items is not an array in AI response",
    });
    return null;
  }

  // Normalize cell values
  data.line_items = data.line_items.map((item) => ({
    columns: (Array.isArray(item.columns) ? item.columns : []).map((cell) =>
      cell == null ? "" : String(cell)
    ),
  }));
  data.column_headers = (Array.isArray(data.column_headers) ? data.column_headers : []).map(
    (h) => (h == null ? "" : String(h))
  );

  if (data.column_headers.length === 0) {
    logger.error("[extractionRouter] column_headers empty — no table detected", null, ctx);
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    "AI returned empty column_headers",
    });
    return null;
  }

  if (data.line_items.length === 0) {
    logger.error("[extractionRouter] line_items empty — no table detected", null, ctx);
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    "AI returned empty line_items",
    });
    return null;
  }

  // Row-length validation
  const headerCount = data.column_headers.length;
  const badRows     = data.line_items.filter((item) => item.columns.length !== headerCount);
  let   hasMismatch = false;

  if (badRows.length > 0) {
    hasMismatch = true;
    console.error(
      `[extractionRouter] Column mismatch:\n` +
      `    headers: ${headerCount} columns\n` +
      `    bad rows: ${badRows.length}\n` +
      `    first bad row: ${badRows[0].columns.length} values\n` +
      `    invoice: ${data.invoice_number} — supplier: ${data.vendor_name}`
    );
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   data.vendor_name,
      invoiceNumber:  data.invoice_number,
      attachmentName: attachment.filename,
      errorType:      "PARTIAL_EXTRACTION",
      errorDetail:    `Header count ${headerCount} but ${badRows.length} rows have wrong column count. First bad row: ${badRows[0].columns.length} values.`,
    });
  }

  return {
    invoice_number: String(data.invoice_number ?? ""),
    vendor_name:    String(data.vendor_name    ?? ""),
    column_headers: data.column_headers,
    line_items:     data.line_items,
    hasMismatch,
  };
}

// ─── Claude vision extraction (images + scanned PDFs) ────────────────────────

/**
 * Send an attachment to Claude Haiku as base64 image/PDF and extract invoice data.
 * Images use the `image` content block; PDFs use the `document` content block.
 *
 * @param {import("./imapClient.js").Attachment} attachment
 * @returns {Promise<import("./openaiService.js").InvoiceResult|null>}
 */
async function extractWithClaude(attachment) {
  const ctx   = { uid: attachment.uid, filename: attachment.filename, mimeType: attachment.mimeType };
  const isPdf = attachment.mimeType === "application/pdf";

  if (attachment.buffer.length > MAX_INLINE_BYTES) {
    logger.warn("[extractionRouter] attachment exceeds Claude inline limit", {
      ...ctx, bytes: attachment.buffer.length, maxBytes: MAX_INLINE_BYTES,
    });
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "AI_EXTRACTION_FAILED",
      errorDetail:    `Attachment too large for Claude inline (${attachment.buffer.length} bytes, max ${MAX_INLINE_BYTES})`,
    });
    return null;
  }

  const base64       = attachment.buffer.toString("base64");
  const trueMimeType = detectImageMime(attachment.buffer) ?? attachment.mimeType;
  const mediaBlock = isPdf
    ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: base64 } }
    : { type: "image",    source: { type: "base64", media_type: trueMimeType,       data: base64 } };

  let response;
  try {
    response = await withRetry(
      () => getAnthropicClient().messages.create({
        model:      process.env.VISION_MODEL ?? "claude-haiku-4-5-20251001",
        max_tokens: 4096,
        system:     SYSTEM_PROMPT,
        messages:   [{ role: "user", content: [mediaBlock, { type: "text", text: VISION_USER_PROMPT }] }],
      }),
      { maxAttempts: 3, label: "[extractionRouter][claude-vision]", retryable: isRetryableError }
    );
  } catch (err) {
    logger.error("[extractionRouter] Claude vision call failed", err, ctx);
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "AI_EXTRACTION_FAILED",
      errorDetail:    err,
    });
    return null;
  }

  if (response.stop_reason === "max_tokens") {
    logger.warn("[extractionRouter] Claude vision response truncated", { ...ctx, stop_reason: "max_tokens" });
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "PARTIAL_EXTRACTION",
      errorDetail:    "Claude vision response truncated (stop_reason=max_tokens). Invoice too large.",
    });
    return null;
  }

  return parseAIResponse(response.content?.[0]?.text ?? null, attachment, ctx);
}

// ─── pdfplumber text extraction ───────────────────────────────────────────────

/**
 * Extract raw text from a PDF using pdfplumber.
 * Returns the full text string, or null if the PDF has no text layer or pdfplumber fails.
 *
 * @param {import("./imapClient.js").Attachment} attachment
 * @returns {Promise<string|null>}
 */
async function extractTextFromPdf(attachment) {
  const tmpPath = join(tmpdir(), `${randomUUID()}-${attachment.filename}`);

  try {
    await writeFile(tmpPath, attachment.buffer);

    const raw = await new Promise((resolve, reject) => {
      const py     = spawn(PYTHON_BIN, [EXTRACT_SCRIPT, tmpPath]);
      let stdout   = "";
      let stderr   = "";

      const timer = setTimeout(() => {
        py.kill("SIGKILL");
        reject(new Error("pdfplumber text extraction timed out after 30 seconds"));
      }, 30_000);

      py.stdout.on("data", (chunk) => { stdout += chunk; });
      py.stderr.on("data", (chunk) => { stderr += chunk; });

      py.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0 && !stdout.trim()) {
          reject(new Error(`${PYTHON_BIN} exited with code ${code}: ${stderr.slice(0, 200)}`));
        } else {
          resolve(stdout.trim());
        }
      });

      py.on("error", (err) => { clearTimeout(timer); reject(err); });
    });

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }

    if (parsed.error || !parsed.text?.trim()) return null;
    return parsed.text;

  } catch (err) {
    logger.warn("[extractionRouter] pdfplumber text extraction failed", {
      filename: attachment.filename,
      error:    /** @type {any} */ (err)?.message,
    });
    return null;
  } finally {
    unlink(tmpPath).catch(() => {});
  }
}

// ─── GPT-4o mini text extraction (digital PDFs) ──────────────────────────────

/**
 * Send tab-delimited extracted PDF text to GPT-4o mini and extract invoice data.
 *
 * @param {import("./imapClient.js").Attachment} attachment
 * @param {string} rawText   — tab-delimited text extracted by pdfplumber
 * @returns {Promise<import("./openaiService.js").InvoiceResult|null>}
 */
async function extractWithOpenAIText(attachment, rawText) {
  const ctx = { uid: attachment.uid, filename: attachment.filename };

  let response;
  try {
    response = await withRetry(
      () => getOpenAIClient().chat.completions.create({
        model:           process.env.OPENAI_TEXT_MODEL ?? "gpt-4o-mini",
        response_format: {
          type:        "json_schema",
          json_schema: { name: "invoice", strict: true, schema: OPENAI_RESPONSE_SCHEMA },
        },
        messages: [
          { role: "system", content: TEXT_SYSTEM_PROMPT },
          { role: "user",   content: TEXT_USER_PROMPT + "\n\n" + rawText },
        ],
        temperature: 0,
        max_tokens:  16000,
      }),
      { maxAttempts: 3, label: "[extractionRouter][gpt-text]", retryable: isRetryableError }
    );
  } catch (err) {
    logger.error("[extractionRouter] GPT-4o mini text call failed", err, ctx);
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "AI_EXTRACTION_FAILED",
      errorDetail:    err,
    });
    return null;
  }

  const choice       = response.choices?.[0];
  const finishReason = choice?.finish_reason ?? "stop";
  const rawContent   = choice?.message?.content ?? null;

  if (finishReason === "length") {
    logger.warn("[extractionRouter] GPT-4o mini text response truncated", { ...ctx, finishReason });
    await logInvoiceError({
      spreadsheetId:  attachment.spreadsheetId,
      emailDate:      attachment.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: attachment.filename,
      errorType:      "PARTIAL_EXTRACTION",
      errorDetail:    "GPT-4o mini text response truncated (finish_reason=length). Invoice too large.",
    });
    return null;
  }

  return parseAIResponse(rawContent, attachment, ctx);
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Route an attachment to the correct extraction pipeline and return an InvoiceResult.
 *
 * @param {import("./imapClient.js").Attachment} attachment
 * @returns {Promise<import("./openaiService.js").InvoiceResult|null>}
 */
export async function routeAttachment(attachment) {
  const { filename, mimeType } = attachment;
  const ext = (filename.split(".").pop() ?? "").toLowerCase();

  const isImage = mimeType.startsWith("image/");
  const isPdf   = mimeType === "application/pdf" || ext === "pdf";

  // ── Image path ──────────────────────────────────────────────────────────────
  if (isImage) {
    logger.info("[extractionRouter] routing to Claude vision (image)", { filename, mimeType });
    const result = await extractWithClaude(attachment);
    if (result) {
      logger.info(`[extractionRouter] Image — Claude — ${result.vendor_name} — ${result.invoice_number} — ${result.line_items.length} rows`);
    }
    return result;
  }

  // ── PDF path ────────────────────────────────────────────────────────────────
  if (isPdf) {
    // Step 1: try to get raw text from the PDF
    const rawText = await extractTextFromPdf(attachment);

    if (rawText && rawText.length >= MIN_TEXT_CHARS) {
      // Digital PDF — send text to GPT-4o-mini
      logger.info("[extractionRouter] text layer found — sending to GPT-4o-mini", { filename, chars: rawText.length });
      const result = await extractWithOpenAIText(attachment, rawText);
      if (result) {
        logger.info(`[extractionRouter] PDF+Text — GPT-4o-mini — ${result.vendor_name} — ${result.invoice_number} — ${result.line_items.length} rows`);
        return result;
      }
      // GPT-4o-mini failed — fall through to Claude vision
      logger.warn("[extractionRouter] GPT-4o-mini text call failed — falling back to Claude vision", { filename });
    }

    // Scanned PDF or text extraction failed → Claude vision
    logger.info("[extractionRouter] routing to Claude vision (scan/fallback)", { filename });
    const claudeResult = await extractWithClaude(attachment);
    if (claudeResult) {
      logger.info(`[extractionRouter] PDF+Scan — Claude — ${claudeResult.vendor_name} — ${claudeResult.invoice_number} — ${claudeResult.line_items.length} rows`);
    }
    return claudeResult;
  }

  // ── Unknown type ────────────────────────────────────────────────────────────
  logger.warn("[extractionRouter] unrecognised attachment type", { filename, mimeType });
  await logInvoiceError({
    emailDate:      attachment.emailDate ?? null,
    supplierName:   null,
    invoiceNumber:  null,
    attachmentName: filename,
    errorType:      "UNKNOWN_ERROR",
    errorDetail:    `Unrecognised attachment type: ${filename} (${mimeType})`,
  });
  return null;
}
