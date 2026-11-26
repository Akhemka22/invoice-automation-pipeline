/**
 * googleSheetsService.js
 * Appends extracted invoice rows into a daywise Google Sheet tab.
 *
 * Rules
 * ──────────────────────
 *  - Sheet name format:  Invoices_YYYY-MM-DD
 *  - Column A = Status dropdown (Pending / Done / Issue) — first row of each invoice only
 *  - Column B = invoice_number — first row only
 *  - Column C = vendor_name — first row only
 *  - Column D+ = dynamic line_items columns (left-to-right) — every row
 *  - Create the daily sheet if it does not yet exist
 *  - Append rows; never overwrite existing data
 *  - On a brand-new sheet: prepend a header row from the first invoice's column_headers
 *
 * Public interface
 * ────────────────
 *   appendInvoice(invoiceResult) → Promise<void>
 */

import fs from "fs";
import path from "path";
import { google } from "googleapis";
import logger from "./logger.js";
import { withRetry, isFatalError } from "./utils/retry.js";
import { logInvoiceError } from "./errorLogService.js";

// ─── Types (JSDoc) ────────────────────────────────────────────────────────────

/**
 * @typedef {Object} InvoiceResult
 * @property {string}     invoice_number
 * @property {string}     vendor_name
 * @property {string[]}   column_headers
 * @property {{ columns: string[] }[]} line_items
 */

// ─── Auth singleton ───────────────────────────────────────────────────────────

/** @type {import("googleapis").sheets_v4.Sheets|null} */
let _sheetsApi = null;

/**
 * Initialise and cache the Google Sheets API client.
 *
 * Supports two credential formats for GOOGLE_SERVICE_ACCOUNT_JSON:
 *   1. File path  — "./credentials/google-service-account.json"
 *   2. Inline JSON string — '{"type":"service_account",...}' (Docker / CI)
 *
 * @returns {Promise<import("googleapis").sheets_v4.Sheets>}
 */
async function getSheetsApi() {
  if (_sheetsApi) return _sheetsApi;

  const envValue = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!envValue) {
    throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set");
  }

  let credentials;
  if (envValue.trimStart().startsWith("{")) {
    // Inline JSON (environment variable contains the key file content directly)
    try {
      credentials = JSON.parse(envValue);
    } catch (err) {
      logger.error("[googleSheetsService] GOOGLE_SERVICE_ACCOUNT_JSON is not valid JSON", err);
      throw err;
    }
  } else {
    // File path
    const keyPath = path.resolve(envValue);
    let raw;
    try {
      raw = fs.readFileSync(keyPath, "utf8");
    } catch (err) {
      logger.error("[googleSheetsService] cannot read service account key file", err, { keyPath });
      throw err;
    }
    try {
      credentials = JSON.parse(raw);
    } catch (err) {
      logger.error("[googleSheetsService] service account key file is not valid JSON", err, {
        keyPath,
      });
      throw err;
    }
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  try {
    const authClient = await auth.getClient();
    _sheetsApi = google.sheets({ version: "v4", auth: authClient });
  } catch (err) {
    // Auth failures (invalid key, wrong scopes) are fatal
    logger.error("[googleSheetsService] Google auth failed — exiting", err);
    process.exit(1);
  }

  return _sheetsApi;
}

// ─── Sheet name helper ────────────────────────────────────────────────────────

/**
 * Return today's sheet name in the Invoices_YYYY-MM-DD format.
 * @returns {string}
 */
function todaySheetName() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm   = String(d.getMonth() + 1).padStart(2, "0");
  const dd   = String(d.getDate()).padStart(2, "0");
  return `Invoices_${yyyy}-${mm}-${dd}`;
}

// ─── Sheet existence & creation ───────────────────────────────────────────────

/**
 * Ensure the target sheet tab exists in the spreadsheet.
 * Creates it if missing.
 *
 * @param {import("googleapis").sheets_v4.Sheets} sheets
 * @param {string} spreadsheetId
 * @param {string} sheetName
 * @returns {Promise<{ isNew: boolean, sheetId: number }>}
 */
async function ensureSheetExists(sheets, spreadsheetId, sheetName) {
  const maxAttempts = Number(process.env.SHEETS_MAX_RETRIES ?? 3);

  // ── Check if the sheet already exists ────────────────────────────────────
  let spreadsheet;
  try {
    const res = await withRetry(
      () =>
        sheets.spreadsheets.get({
          spreadsheetId,
          fields: "sheets.properties",
        }),
      { maxAttempts, label: "[googleSheetsService]" }
    );
    spreadsheet = res.data;
  } catch (err) {
    const status = /** @type {any} */ (err)?.code ?? /** @type {any} */ (err)?.status;
    if (status === 404) {
      logger.error(
        "[googleSheetsService] spreadsheet not found — check GOOGLE_SPREADSHEET_ID",
        err,
        { spreadsheetId }
      );
      throw err;
    }
    if (isFatalError(err)) {
      logger.error("[googleSheetsService] fatal Google auth error", err);
      throw err;
    }
    throw err;
  }

  const found = (spreadsheet.sheets ?? []).find(
    (s) => s.properties?.title === sheetName
  );

  if (found) {
    return { isNew: false, sheetId: found.properties?.sheetId ?? 0 };
  }

  // ── Create the sheet tab ──────────────────────────────────────────────────
  logger.info("[googleSheetsService] creating new sheet tab", { sheetName });

  let createRes;
  try {
    createRes = await withRetry(
      () =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [
              {
                addSheet: {
                  properties: { title: sheetName },
                },
              },
            ],
          },
        }),
      { maxAttempts, label: "[googleSheetsService]" }
    );
  } catch (err) {
    if (isFatalError(err)) {
      logger.error("[googleSheetsService] fatal error creating sheet tab", err);
      throw err;
    }
    throw err;
  }

  const sheetId = createRes.data.replies?.[0]?.addSheet?.properties?.sheetId ?? 0;
  return { isNew: true, sheetId };
}

// ─── Row builder ──────────────────────────────────────────────────────────────

/**
 * Sanitize a single extracted cell value before writing to Sheets.
 * Strips thousands-separator commas from numeric values so ERP copy-paste doesn't break.
 * Only strips commas when the entire value (ignoring sign/decimals) looks like a number.
 * Text cells (descriptions, HSN codes without commas, etc.) are returned unchanged.
 *
 * Examples: "1,895.00" → "1895.00"  |  "46,350" → "46350"  |  "90 Pcs" → "90 Pcs"
 *
 * @param {string|null|undefined} cell
 * @returns {string}
 */
function sanitizeCell(cell) {
  const s = (cell == null ? "" : String(cell)).trim();
  // Match: optional minus, digits-and-commas, optional decimal part
  if (/^-?[\d,]+(\.\d+)?$/.test(s)) return s.replace(/,/g, "");
  return s;
}

/**
 * Build the 2-D array of cell values for one invoice.
 * First row:       [Status="Pending", invoice_number, vendor_name, ...item.columns]
 * Subsequent rows: ["",               "",             "",          ...item.columns]
 *
 * @param {InvoiceResult} invoiceResult
 * @returns {string[][]}
 */
function buildRows(invoiceResult) {
  return invoiceResult.line_items.map((item) => {
    const cells = (Array.isArray(item.columns) ? item.columns : []).map(sanitizeCell);
    return ["", "", "", ...cells];
  });
}

/**
 * Generate Excel-style column labels: A, B, ..., Z, AA, AB, ... for n columns.
 * @param {number} count
 * @returns {string[]}
 */
/**
 * Convert a 0-based column index to a spreadsheet column letter (A, B, ..., Z, AA, ...).
 * @param {number} colIndex
 * @returns {string}
 */
function colIndexToLetter(colIndex) {
  let letter = "", n = colIndex;
  do {
    letter = String.fromCharCode(65 + (n % 26)) + letter;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return letter;
}

function makeLetterHeaders(count) {
  const labels = [];
  for (let i = 0; i < count; i++) {
    let n = i, label = "";
    do {
      label = String.fromCharCode(65 + (n % 26)) + label;
      n = Math.floor(n / 26) - 1;
    } while (n >= 0);
    labels.push(label);
  }
  return labels;
}

// ─── Range helpers ────────────────────────────────────────────────────────────

/**
 * Parse the 0-based start row index from a Sheets API updatedRange string.
 * Input examples: "'Invoices_2026-05-30'!A5:J14"  or  "Sheet1!A1:D3"
 * Returns null if the string cannot be parsed.
 *
 * @param {string|null|undefined} updatedRange
 * @returns {number|null}
 */
function parseFirstRowIndex(updatedRange) {
  if (!updatedRange || typeof updatedRange !== "string") return null;
  const match = updatedRange.match(/!([A-Z]+)(\d+)/);
  if (!match) return null;
  return parseInt(match[2], 10) - 1;  // Sheets API is 1-based; API requests are 0-based
}


// ─── Formatting ───────────────────────────────────────────────────────────────

/**
 * Apply Status dropdown + conditional row colouring to the first row of an invoice block.
 * Non-critical — failures are logged as warn and never propagate.
 *
 * @param {import("googleapis").sheets_v4.Sheets} sheets
 * @param {string}  spreadsheetId
 * @param {number}  sheetId      Numeric sheet ID (from ensureSheetExists)
 * @param {number}  rowIndex0    0-based row index of the invoice header row
 * @param {number}  colCount     Total column count (3 + line_item column count)
 * @param {number}  rowCount     Number of data rows (excluding header and spacer)
 * @param {number}  maxAttempts
 */
async function applyInvoiceFormatting(sheets, spreadsheetId, sheetId, rowIndex0, colCount, rowCount, maxAttempts) {
  const headerRange = {
    sheetId,
    startRowIndex:    rowIndex0,
    endRowIndex:      rowIndex0 + 1,
    startColumnIndex: 0,
    endColumnIndex:   colCount,
  };

  const statusCellRange    = { ...headerRange, endColumnIndex: 1 };
  const headerNonStatusRange = { ...headerRange, startColumnIndex: 1 };

  const fullBlockRange = {
    sheetId,
    startRowIndex:    rowIndex0,
    endRowIndex:      rowIndex0 + 1 + rowCount,
    startColumnIndex: 0,
    endColumnIndex:   colCount,
  };

  const requests = [
    // Dropdown on Status cell (col A)
    {
      setDataValidation: {
        range: statusCellRange,
        rule: {
          condition: {
            type: "ONE_OF_LIST",
            values: [
              { userEnteredValue: "Pending" },
              { userEnteredValue: "Done"    },
              { userEnteredValue: "Issue"   },
            ],
          },
          inputMessage: "Select status",
          strict: true,
          showCustomUi: true,
        },
      },
    },
    // Pending → yellow (header row)
    {
      addConditionalFormatRule: {
        rule: {
          ranges: [headerRange],
          booleanRule: {
            condition: { type: "TEXT_EQ", values: [{ userEnteredValue: "Pending" }] },
            format: { backgroundColor: { red: 1.0, green: 0.95, blue: 0.2 } },
          },
        },
        index: 0,
      },
    },
    // Done → green (header row)
    {
      addConditionalFormatRule: {
        rule: {
          ranges: [headerRange],
          booleanRule: {
            condition: { type: "TEXT_EQ", values: [{ userEnteredValue: "Done" }] },
            format: { backgroundColor: { red: 0.2, green: 0.8, blue: 0.2 } },
          },
        },
        index: 1,
      },
    },
    // Issue → red (header row)
    {
      addConditionalFormatRule: {
        rule: {
          ranges: [headerRange],
          booleanRule: {
            condition: { type: "TEXT_EQ", values: [{ userEnteredValue: "Issue" }] },
            format: { backgroundColor: { red: 1.0, green: 0.3, blue: 0.3 } },
          },
        },
        index: 2,
      },
    },
    // Green background + bold + font 13 on cols B onwards (invoice# / vendor / A,B,C...)
    {
      repeatCell: {
        range: headerNonStatusRange,
        cell: {
          userEnteredFormat: {
            backgroundColor: { red: 0.34, green: 0.73, blue: 0.54 },
            textFormat: { bold: true, fontSize: 13 },
          },
        },
        fields: "userEnteredFormat(backgroundColor,textFormat)",
      },
    },
    // Bold + font 13 on Status cell (col A) — background from conditional rules
    {
      repeatCell: {
        range: statusCellRange,
        cell: {
          userEnteredFormat: {
            textFormat: { bold: true, fontSize: 13 },
          },
        },
        fields: "userEnteredFormat(textFormat)",
      },
    },
    // Borders on full block (header + all data rows)
    {
      updateBorders: {
        range:           fullBlockRange,
        top:             { style: "SOLID", width: 1, color: { red: 0.6, green: 0.6, blue: 0.6 } },
        bottom:          { style: "SOLID", width: 1, color: { red: 0.6, green: 0.6, blue: 0.6 } },
        left:            { style: "SOLID", width: 1, color: { red: 0.6, green: 0.6, blue: 0.6 } },
        right:           { style: "SOLID", width: 1, color: { red: 0.6, green: 0.6, blue: 0.6 } },
        innerHorizontal: { style: "SOLID", width: 1, color: { red: 0.6, green: 0.6, blue: 0.6 } },
        innerVertical:   { style: "SOLID", width: 1, color: { red: 0.6, green: 0.6, blue: 0.6 } },
      },
    },
  ];

  try {
    await withRetry(
      () =>
        sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: { requests },
        }),
      { maxAttempts, label: "[googleSheetsService][formatting]" }
    );
    logger.debug("[googleSheetsService] formatting applied", { sheetId, rowIndex0 });
  } catch (err) {
    logger.warn("[googleSheetsService] failed to apply row formatting (non-critical)", {
      error: /** @type {any} */ (err)?.message,
      rowIndex0,
    });
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Append all line items from an invoice into today's sheet tab.
 * On a freshly-created sheet, a header row is prepended automatically.
 *
 * @param {InvoiceResult} invoiceResult
 * @returns {Promise<void>}
 */
export async function appendInvoice(invoiceResult, attachmentName = "unknown", emailDate = null, spreadsheetId = null) {
  const sheets = await getSheetsApi();
  if (!spreadsheetId) throw new Error("appendInvoice: spreadsheetId is required");
  const sheetName = todaySheetName();
  const maxAttempts   = Number(process.env.SHEETS_MAX_RETRIES ?? 3);

  if (!invoiceResult.line_items || invoiceResult.line_items.length === 0) {
    logger.warn("[googleSheetsService] invoice has no line items — skipping append", {
      invoice_number: invoiceResult.invoice_number,
      vendor_name:    invoiceResult.vendor_name,
      sheetName,
    });
    return;
  }

  logger.info("[googleSheetsService] appending invoice", {
    sheetName,
    invoice_number: invoiceResult.invoice_number,
    vendor_name:    invoiceResult.vendor_name,
    lineItemCount:  invoiceResult.line_items.length,
  });

  // ── Ensure the daily sheet tab exists ─────────────────────────────────────
  const { sheetId } = await ensureSheetExists(sheets, spreadsheetId, sheetName);

  // ── Build value rows ──────────────────────────────────────────────────────
  const statusValue = invoiceResult.hasMismatch ? "Issue" : "Pending";
  const invoiceNum  = String(invoiceResult.invoice_number ?? "");
  const vendorName  = String(invoiceResult.vendor_name    ?? "");

  const dataRows   = buildRows(invoiceResult);
  const colCount   = dataRows[0]?.length ?? 1;
  const invoiceCols = Math.max(colCount - 3, 0);

  // Header row: actual status + invoice# + vendor + letter labels (A, B, C...)
  const headerRow = [statusValue, invoiceNum, vendorName, ...makeLetterHeaders(invoiceCols)];
  const values    = [headerRow, ...dataRows];

  // Total row placeholder — last column gets a SUM formula after we know the row numbers
  values.push(new Array(colCount).fill(""));

  // Spacer row — fill every column with "." so the API never drops it
  values.push(new Array(colCount).fill("."));

  // ── Append rows ───────────────────────────────────────────────────────────
  const range = `'${sheetName}'!A1`;

  let updatedRange = null;
  try {
    const appendRes = await withRetry(
      () =>
        sheets.spreadsheets.values.append({
          spreadsheetId,
          range,
          valueInputOption: "USER_ENTERED",
          insertDataOption: "INSERT_ROWS",
          requestBody: { values },
        }),
      { maxAttempts, label: "[googleSheetsService]" }
    );

    updatedRange = appendRes.data?.updates?.updatedRange ?? null;
    logger.info("[googleSheetsService] rows appended", {
      sheetName,
      invoice_number: invoiceResult.invoice_number,
      rowsWritten:    values.length,
      updatedRange:   updatedRange ?? "unknown",
    });
  } catch (err) {
    await logInvoiceError({
      spreadsheetId,
      emailDate,
      supplierName:   invoiceResult.vendor_name    ?? null,
      invoiceNumber:  invoiceResult.invoice_number ?? null,
      attachmentName,
      errorType:      "SHEET_APPEND_FAILED",
      errorDetail:    err,
    });
    if (isFatalError(err)) {
      logger.error("[googleSheetsService] fatal error appending rows", err, {
        sheetName,
        invoice_number: invoiceResult.invoice_number,
      });
    }
    throw err;
  }

  // ── Apply formatting: green header, borders, dropdown, conditional colours ──
  const firstRowIdx = parseFirstRowIndex(updatedRange);

  if (firstRowIdx !== null) {
    // Write SUM formula into the last column of the total row
    // Layout: header=firstRowIdx, data=firstRowIdx+1..firstRowIdx+N, total=firstRowIdx+N+1
    const dataStartRow1 = firstRowIdx + 2;                       // 1-based
    const dataEndRow1   = firstRowIdx + 1 + dataRows.length;     // 1-based
    const totalRowNum1  = dataEndRow1 + 1;                       // 1-based
    const lastCol       = colIndexToLetter(colCount - 1);
    const sumFormula    = `=SUM(${lastCol}${dataStartRow1}:${lastCol}${dataEndRow1})`;

    try {
      await withRetry(
        () => sheets.spreadsheets.values.update({
          spreadsheetId,
          range:            `'${sheetName}'!${lastCol}${totalRowNum1}`,
          valueInputOption: "USER_ENTERED",
          requestBody:      { values: [[sumFormula]] },
        }),
        { maxAttempts, label: "[googleSheetsService][total-sum]" }
      );
      logger.debug("[googleSheetsService] total SUM written", { lastCol, totalRowNum1, sumFormula });

      // Bold + green background on the total cell
      const totalCellRange = {
        sheetId,
        startRowIndex:    firstRowIdx + 1 + dataRows.length,  // 0-based total row
        endRowIndex:      firstRowIdx + 1 + dataRows.length + 1,
        startColumnIndex: colCount - 1,
        endColumnIndex:   colCount,
      };
      await withRetry(
        () => sheets.spreadsheets.batchUpdate({
          spreadsheetId,
          requestBody: {
            requests: [{
              repeatCell: {
                range: totalCellRange,
                cell: {
                  userEnteredFormat: {
                    backgroundColor: { red: 0.34, green: 0.73, blue: 0.54 },
                    textFormat:      { bold: true, fontSize: 13 },
                  },
                },
                fields: "userEnteredFormat(backgroundColor,textFormat)",
              },
            }],
          },
        }),
        { maxAttempts, label: "[googleSheetsService][total-format]" }
      );
    } catch (err) {
      logger.warn("[googleSheetsService] failed to write total SUM (non-critical)", {
        error: /** @type {any} */ (err)?.message,
      });
    }

    // Borders cover header + data rows + total row (dataRows.length + 1)
    await applyInvoiceFormatting(sheets, spreadsheetId, sheetId, firstRowIdx, colCount, dataRows.length + 1, maxAttempts);
  } else {
    logger.warn("[googleSheetsService] could not parse updatedRange — skipping row formatting", {
      sheetName,
      updatedRange,
    });
  }

}
