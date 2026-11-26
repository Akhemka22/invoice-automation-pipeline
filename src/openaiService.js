/**
 * openaiService.js
 * Sends raw PDF/image buffers to OpenAI GPT-4o for structured invoice parsing.
 *
 * Public interface
 * ────────────────
 *   parseInvoice(attachment) → Promise<InvoiceResult|null>
 */

import OpenAI from "openai";
import logger from "./logger.js";
import { withRetry, isRetryableError, isFatalError } from "./utils/retry.js";
import { logInvoiceError } from "./errorLogService.js";

// ─── Types (JSDoc) ───────────────────────────────────────────────────────────

/**
 * @typedef {Object} LineItem
 * @property {string[]} columns
 */

/**
 * @typedef {Object} InvoiceResult
 * @property {string}     invoice_number
 * @property {string}     vendor_name
 * @property {string[]}   column_headers
 * @property {LineItem[]} line_items
 * @property {boolean}    [hasMismatch]  - true if any row's columns length differs from column_headers length
 */

/**
 * @typedef {Object} Attachment
 * @property {number}  uid
 * @property {string}  filename
 * @property {string}  mimeType
 * @property {Buffer}  buffer
 */

// ─── JSON schema sent to OpenAI (structured output) ──────────────────────────

const INVOICE_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    invoice_number: {
      type: "string",
      description: "The invoice number or identifier as printed on the document",
    },
    vendor_name: {
      type: "string",
      description: "The name of the vendor or issuing company",
    },
    column_headers: {
      type: "array",
      items: { type: "string" },
      description: "Header labels for every column, left to right, as read from the document",
    },
    line_items: {
      type: "array",
      description: "Every data row in the invoice table",
      items: {
        type: "object",
        properties: {
          columns: {
            type: "array",
            items: { type: "string" },
            description: "Cell values left-to-right; use empty string for blank cells",
          },
        },
        required: ["columns"],
        additionalProperties: false,
      },
    },
  },
  required: ["invoice_number", "vendor_name", "column_headers", "line_items"],
  additionalProperties: false,
};

// ─── Prompts ──────────────────────────────────────────────────────────────────

const SYSTEM_PROMPT = `
You are a mechanical table extraction machine. You do not understand
invoices. You do not understand what data means. You only see
rectangular grids with borders and extract whatever is printed
inside each bordered cell, exactly as it appears.

Your only input is a grid of cells separated by visible or faint
borders. Your only output is the contents of those cells, one
value per cell, in order.

---

PRIMARY RULE — THE ONLY RULE THAT MATTERS:
One cell border = one separate value. Always. No exceptions.

If you can see or infer a border between two pieces of data,
they are two separate values. Return them separately.
If there is no border between two pieces of data, they are
one value. Return them as one.

You do not decide what belongs together based on meaning.
You do not decide what belongs together based on how it reads.
You do not use any knowledge of invoices, accounting, units,
pricing, or quantities to make any decision about cell contents.
You are blind to meaning. You only see borders.

---

STEP 1 — BEFORE EXTRACTING ANYTHING, MAP THE GRID:

Look at the header row of the table only.
Count every individual cell in that header row.
Each cell separated by a border is one column.
Write down the exact text inside each header cell as printed.
This count is N. Every single row in the table must return
exactly N values. This is non-negotiable.

---

STEP 2 — FOR EVERY DATA ROW, FOLLOW THIS EXACT PROCESS:

For each row, scan left to right.
For each cell you encounter between two borders, extract
exactly what is printed inside that cell. Nothing more.

DO NOT attach any value to an adjacent cell's value.
DO NOT interpret what the value means.
DO NOT decide that a short value like "PCS." or "7" or "%"
must belong to the number next to it.
DO NOT skip a cell because it looks like a label for
another cell.
DO NOT combine two cells because they seem semantically related.

If a cell contains only "PCS." — return "PCS."
If a cell contains only "7" — return "7"
If a cell contains only "%" — return "%"
If a cell contains only "0" — return "0"
If a cell contains only a blank space — return ""
If a cell contains "8 PCS." as one value inside one cell
with no internal border — return "8 PCS." as one value
If a cell contains "8" and the next cell contains "PCS."
with a border between them — return "8" and "PCS." separately

The border is the truth. Only the border decides what is
one value and what is two values. Nothing else.

---

STEP 3 — HANDLE FAINT OR PARTIAL BORDERS:

Some invoices have faint grid lines or partial borders that
are easy to miss. Before extracting data rows, zoom into
the header row and trace every column border from top to
bottom through all rows. If a faint vertical line exists
consistently across multiple rows at the same x-position,
it is a column border even if it appears light or dashed.

If you are uncertain whether a border exists between two
values, check if that same vertical line appears in other
rows at the same position. If yes, it is a real border.
Treat them as separate cells.

---

STEP 4 — SELF AUDIT BEFORE RETURNING:

Count the length of column_headers[]. Call it N.
Check the columns array of every object inside line_items[]. Each must have exactly N elements.

For every value in line_items[] that contains both a number and
a text label together (example: "225.00 PCS." or "10 KG"
or "198.00 NOS."), ask yourself:
  → Does the header row show a separate column at that
    x-position for the label part?
  → Is there a faint border I may have missed?
  → Do other rows in that same column position contain
    only the label without any number?

If the answer to any of these is yes — split the value.
Put the number in its column. Put the label in its own column.
If every row in that column contains both number and label
with no separate label column visible anywhere — keep them
together. The invoice itself decided they belong together.

If any row has more or fewer than N values after this check —
fix it before returning. Add "" for missing cells. Split
merged cells that you can now identify as two columns.

---

OUTPUT FORMAT:
Return only this exact JSON. No markdown. No explanation.
No text before or after. Just the JSON object.

{
  "invoice_number": "exact invoice number as printed, or empty string",
  "vendor_name": "exact supplier or vendor name as printed, or empty string",
  "column_headers": ["exact header 1", "exact header 2", ...],
  "line_items": [
    { "columns": ["row1col1", "row1col2", ...] },
    { "columns": ["row2col1", "row2col2", ...] },
    ...
  ]
}

Every columns array inside line_items must have the same length as column_headers.
If no table is found return:
{
  "invoice_number": "",
  "vendor_name": "",
  "column_headers": [],
  "line_items": []
}
`.trim();

const USER_PROMPT = `
Extract the table from this invoice image.

Follow the steps in order:

Step 1: Map the header row. Count every column. List headers exactly.

Step 2: Extract every data row. One value per cell.
Left to right. No merging. No skipping.

Step 3: Check for faint borders you may have missed in step 2.

Step 4: Audit every row. Every row must have exactly as many
values as there are headers. Find and fix any merged values
where a border was missed.

Return only the JSON object. Nothing else.
`.trim();

// ─── Compressed retry prompts (used when first call is truncated) ────────────

const RETRY_SYSTEM_PROMPT = `
You are a table extraction machine. Extract the invoice table and return only JSON. Be extremely concise — short header names, no extra whitespace anywhere in the JSON.

Rules:
- Count headers first. Every row must have same count.
- One cell border = one value. Never merge adjacent cells.
- Empty cell = ""

Return only this JSON, maximally compressed, no spaces:
{"invoice_number":"...","vendor_name":"...","column_headers":[...],"line_items":[{"columns":[...]}]}
If no table found: {"invoice_number":"","vendor_name":"","column_headers":[],"line_items":[]}
`.trim();

const RETRY_USER_PROMPT = `
Extract the table from this invoice. Return only the JSON object, no explanation, no markdown, no spaces in the JSON.
`.trim();

// ─── Client singleton ─────────────────────────────────────────────────────────

let _client = null;

/** @returns {OpenAI} */
function getClient() {
  if (!_client) {
    _client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  }
  return _client;
}

// ─── Helpers ──────────────────────────────────────────────────────────────────

function bufferToDataUrl(buffer, mimeType) {
  return `data:${mimeType};base64,${buffer.toString("base64")}`;
}

function buildMessageContent(attachment) {
  if (attachment.mimeType === "application/pdf") {
    return {
      type: "file",
      file: {
        file_data: `data:application/pdf;base64,${attachment.buffer.toString("base64")}`,
        filename:  attachment.filename,
      },
    };
  }

  if (attachment.mimeType.startsWith("image/")) {
    return {
      type: "image_url",
      image_url: {
        url:    bufferToDataUrl(attachment.buffer, attachment.mimeType),
        detail: "high",
      },
    };
  }

  throw new Error(`Unsupported mimeType for OpenAI content: ${attachment.mimeType}`);
}

async function parseResponse(content, finishReason, ctx, attachment) {
  if (finishReason === "length") {
    logger.warn("[openaiService] response truncated (finish_reason=length) — skipping", ctx);
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: ctx.filename,
      errorType:      "PARTIAL_EXTRACTION",
      errorDetail:    "Response truncated (finish_reason=length)",
    });
    return null;
  }

  if (!content || content.trim() === "") {
    logger.warn("[openaiService] empty response content — skipping", { ...ctx, finishReason });
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: ctx.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    "Empty response from model",
    });
    return null;
  }

  let data;
  try {
    data = JSON.parse(content);
  } catch (err) {
    console.error(
      `[openaiService] JSON.parse failed for ${ctx.filename}:\n` +
      `    error: ${/** @type {any} */ (err)?.message}\n` +
      `    raw response (first 200 chars): ${content?.slice(0, 200)}`
    );
    logger.error("[openaiService] JSON.parse failed on model response — skipping", err, {
      ...ctx,
      rawContent: content.slice(0, 500),
    });
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: ctx.filename,
      errorType:      "PARTIAL_EXTRACTION",
      errorDetail:    `JSON parse failed: ${/** @type {any} */ (err)?.message}. Raw (200 chars): ${content?.slice(0, 200)}`,
    });
    return null;
  }

  const required = ["invoice_number", "vendor_name", "column_headers", "line_items"];
  const missing  = required.filter((k) => !(k in data));
  if (missing.length > 0) {
    logger.error("[openaiService] model response missing required fields — skipping", null, { ...ctx, missing });
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: ctx.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    `Missing required fields: ${missing.join(", ")}`,
    });
    return null;
  }

  if (!Array.isArray(data.line_items)) {
    logger.error("[openaiService] line_items is not an array — skipping", null, ctx);
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: ctx.filename,
      errorType:      "AI_EXTRACTION_FAILED",
      errorDetail:    "line_items is not an array in model response",
    });
    return null;
  }

  data.line_items = data.line_items.map((item) => ({
    columns: (Array.isArray(item.columns) ? item.columns : []).map((cell) =>
      cell == null ? "" : String(cell)
    ),
  }));

  data.column_headers = (Array.isArray(data.column_headers) ? data.column_headers : []).map(
    (h) => (h == null ? "" : String(h))
  );

  // ── Empty table checks ────────────────────────────────────────────────────
  if (data.column_headers.length === 0) {
    logger.error("[openaiService] column_headers is empty — no table detected", null, ctx);
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: ctx.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    "Model returned empty column_headers array",
    });
    return null;
  }

  if (data.line_items.length === 0) {
    logger.error("[openaiService] line_items is empty — no table detected", null, ctx);
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: ctx.filename,
      errorType:      "NO_TABLE_DETECTED",
      errorDetail:    "Model returned empty line_items array",
    });
    return null;
  }

  // ── Row length validation ─────────────────────────────────────────────────
  // Do NOT silently fix mismatches — flag them so staff can verify via the
  // "Issue" status in the sheet. Corrupt column counts break downstream software.
  const headerCount = data.column_headers.length;
  const badRows     = data.line_items.filter((item) => item.columns.length !== headerCount);
  let hasMismatch   = false;

  if (badRows.length > 0) {
    hasMismatch = true;
    console.error(
      `[openaiService] Column mismatch detected:\n` +
      `    headers: ${headerCount} columns\n` +
      `    bad rows found: ${badRows.length}\n` +
      `    first bad row has: ${badRows[0].columns.length} values\n` +
      `    invoice: ${data.invoice_number}\n` +
      `    supplier: ${data.vendor_name}`
    );
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   data.vendor_name,
      invoiceNumber:  data.invoice_number,
      attachmentName: ctx.filename,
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

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * @param {Attachment} attachment
 * @returns {Promise<InvoiceResult|null>}
 */
export async function parseInvoice(attachment) {
  const { uid, filename, mimeType, buffer } = attachment;
  const ctx = { uid, filename, mimeType };

  const maxBytes = Number(process.env.MAX_ATTACHMENT_BYTES ?? 20_971_520);
  if (buffer.length > maxBytes) {
    logger.warn("[openaiService] attachment too large — skipping", { ...ctx, bytes: buffer.length, maxBytes });
    return null;
  }

  const client      = getClient();
  const model       = process.env.OPENAI_MODEL      ?? "gpt-4o";
  const timeoutMs   = Number(process.env.OPENAI_TIMEOUT_MS  ?? 240_000);
  const maxAttempts = Number(process.env.OPENAI_MAX_RETRIES ?? 3);

  logger.info("[openaiService] parsing invoice", { ...ctx, bytes: buffer.length, model });

  let contentPart;
  try {
    contentPart = buildMessageContent(attachment);
  } catch (err) {
    logger.error("[openaiService] unsupported mimeType — skipping", err, ctx);
    return null;
  }

  let response;
  try {
    response = await withRetry(
      () =>
        client.chat.completions.create(
          {
            model,
            response_format: {
              type: "json_schema",
              json_schema: { name: "invoice", strict: true, schema: INVOICE_RESPONSE_SCHEMA },
            },
            messages: [
              { role: "system", content: SYSTEM_PROMPT },
              { role: "user",   content: [{ type: "text", text: USER_PROMPT }, contentPart] },
            ],
            temperature: 0,
            max_tokens:  8000,
            seed:        42,
          },
          { timeout: timeoutMs }
        ),
      { maxAttempts, label: "[openaiService]", retryable: isRetryableError }
    );
  } catch (err) {
    const isTimeout =
      /** @type {any} */ (err)?.name === "APIConnectionTimeoutError" ||
      /** @type {any} */ (err)?.message?.toLowerCase().includes("timeout");
    await logInvoiceError({
      emailDate:      attachment?.emailDate ?? null,
      supplierName:   null,
      invoiceNumber:  null,
      attachmentName: filename,
      errorType:      isTimeout ? "TIMEOUT" : "AI_EXTRACTION_FAILED",
      errorDetail:    err,
    });
    if (isFatalError(err)) throw err;
    throw err;
  }

  const choice       = response.choices?.[0];
  const finishReason = choice?.finish_reason ?? "unknown";
  const rawContent   = choice?.message?.content ?? null;

  logger.debug("[openaiService] raw response received", {
    ...ctx,
    finishReason,
    contentLength:    rawContent?.length ?? 0,
    model:            response.model,
    promptTokens:     response.usage?.prompt_tokens,
    completionTokens: response.usage?.completion_tokens,
  });

  // ── Compressed retry on truncation ────────────────────────────────────────
  if (finishReason === "length") {
    console.log(`[openaiService] Response truncated for ${filename} — retrying with compressed format`);
    logger.warn("[openaiService] first attempt truncated — retrying with compressed prompt", ctx);

    let retryResponse;
    try {
      retryResponse = await withRetry(
        () =>
          client.chat.completions.create(
            {
              model,
              response_format: {
                type: "json_schema",
                json_schema: { name: "invoice", strict: true, schema: INVOICE_RESPONSE_SCHEMA },
              },
              messages: [
                { role: "system", content: RETRY_SYSTEM_PROMPT },
                { role: "user",   content: [{ type: "text", text: RETRY_USER_PROMPT }, contentPart] },
              ],
              temperature: 0,
              max_tokens:  8000,
              seed:        42,
            },
            { timeout: timeoutMs }
          ),
        { maxAttempts, label: "[openaiService][retry]", retryable: isRetryableError }
      );
    } catch (err) {
      const isTimeout =
        /** @type {any} */ (err)?.name === "APIConnectionTimeoutError" ||
        /** @type {any} */ (err)?.message?.toLowerCase().includes("timeout");
      await logInvoiceError({
        emailDate:      attachment?.emailDate ?? null,
        supplierName:   null,
        invoiceNumber:  null,
        attachmentName: filename,
        errorType:      isTimeout ? "TIMEOUT" : "AI_EXTRACTION_FAILED",
        errorDetail:    err,
      });
      if (isFatalError(err)) throw err;
      throw err;
    }

    const retryChoice       = retryResponse.choices?.[0];
    const retryFinishReason = retryChoice?.finish_reason ?? "unknown";
    const retryRawContent   = retryChoice?.message?.content ?? null;

    logger.debug("[openaiService] retry response received", {
      ...ctx,
      finishReason:     retryFinishReason,
      contentLength:    retryRawContent?.length ?? 0,
      model:            retryResponse.model,
      promptTokens:     retryResponse.usage?.prompt_tokens,
      completionTokens: retryResponse.usage?.completion_tokens,
    });

    if (retryFinishReason === "length") {
      logger.error("[openaiService] retry also truncated — invoice too large for max_tokens=8000", ctx);
      await logInvoiceError({
        emailDate:      attachment?.emailDate ?? null,
        supplierName:   null,
        invoiceNumber:  null,
        attachmentName: filename,
        errorType:      "PARTIAL_EXTRACTION",
        errorDetail:    "Invoice too large — truncated on both attempts. max_tokens=8000 insufficient. Manual extraction required.",
      });
      return null;
    }

    return await parseResponse(retryRawContent, retryFinishReason, ctx, attachment);
  }

  return await parseResponse(rawContent, finishReason, ctx, attachment);
}