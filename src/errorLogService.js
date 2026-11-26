/**
 * errorLogService.js
 * Logs invoice processing failures to a persistent "Errors" sheet tab.
 *
 * Public interface
 * ────────────────
 *   logInvoiceError(params) → Promise<void>   (never throws)
 *
 * Design notes
 * ────────────
 *   - Owns its own Sheets API singleton — does NOT import from googleSheetsService.js
 *     to avoid circular dependencies.
 *   - Entire logInvoiceError() is wrapped in try/catch; a failure here must never
 *     block or crash the main invoice processing cycle.
 *   - The "Errors" sheet is created once on first use and cached by sheetId.
 */

import fs   from "fs";
import path from "path";
import { google } from "googleapis";
import logger from "./logger.js";

// ─── Constants ────────────────────────────────────────────────────────────────

const ERROR_SHEET_NAME = "Errors";

const ERROR_HEADER = [
  "Status",
  "Date Received",
  "Supplier Name",
  "Invoice Number",
  "Attachment Filename",
  "Error Type",
  "Error Detail",
  "Resolved At",
];

const COL_COUNT = ERROR_HEADER.length;  // 8

// ─── Module-level caches ──────────────────────────────────────────────────────

/** @type {import("googleapis").sheets_v4.Sheets|null} */
let _sheetsApi = null;

/** Cached numeric sheetId per spreadsheet — key: spreadsheetId, value: sheetId */
const _errorSheetIds = new Map();

// ─── Auth ─────────────────────────────────────────────────────────────────────

/**
 * Initialise and cache the Google Sheets API client.
 * Duplicated from googleSheetsService.js intentionally — importing from there
 * would create a circular dependency since it will import back from here.
 *
 * @returns {Promise<import("googleapis").sheets_v4.Sheets>}
 */
async function getSheetsApi() {
  if (_sheetsApi) return _sheetsApi;

  const envValue = process.env.GOOGLE_SERVICE_ACCOUNT_JSON;
  if (!envValue) throw new Error("GOOGLE_SERVICE_ACCOUNT_JSON is not set");

  let credentials;
  if (envValue.trimStart().startsWith("{")) {
    credentials = JSON.parse(envValue);
  } else {
    const keyPath = path.resolve(envValue);
    credentials = JSON.parse(fs.readFileSync(keyPath, "utf8"));
  }

  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });

  const authClient = await auth.getClient();
  _sheetsApi = google.sheets({ version: "v4", auth: authClient });
  return _sheetsApi;
}

// ─── Error sheet bootstrap ────────────────────────────────────────────────────

/**
 * Ensure the "Errors" sheet tab exists with frozen header, Status dropdown,
 * and conditional row colouring. Idempotent — safe to call on every error log.
 * Caches the numeric sheetId after the first successful call.
 *
 * @param {import("googleapis").sheets_v4.Sheets} sheets
 * @param {string} spreadsheetId
 * @returns {Promise<void>}
 */
async function ensureErrorSheet(sheets, spreadsheetId) {
  if (_errorSheetIds.has(spreadsheetId)) return;  // already set up for this spreadsheet

  // ── Check if the sheet exists ──────────────────────────────────────────────
  const metaRes = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties",
  });

  const existing = (metaRes.data.sheets ?? []).find(
    (s) => s.properties?.title === ERROR_SHEET_NAME
  );

  if (existing) {
    _errorSheetIds.set(spreadsheetId, existing.properties?.sheetId ?? 0);
    return;
  }

  // ── Create the sheet + bootstrap formatting in one batchUpdate ────────────
  logger.info("[errorLogService] creating Errors sheet tab", { spreadsheetId });

  // Step 1: addSheet to get the new sheetId
  const createRes = await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [{ addSheet: { properties: { title: ERROR_SHEET_NAME } } }],
    },
  });

  const newSheetId = createRes.data.replies?.[0]?.addSheet?.properties?.sheetId ?? 0;
  _errorSheetIds.set(spreadsheetId, newSheetId);

  const dataRange = {
    sheetId:          newSheetId,
    startRowIndex:    1,        // skip header row
    endRowIndex:      10000,
    startColumnIndex: 0,
    endColumnIndex:   COL_COUNT,
  };

  const statusColRange = { ...dataRange, endColumnIndex: 1 };

  // Step 2: freeze header + validation + conditional formatting
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId,
    requestBody: {
      requests: [
        // Freeze header row
        {
          updateSheetProperties: {
            properties: {
              sheetId:         newSheetId,
              gridProperties:  { frozenRowCount: 1 },
            },
            fields: "gridProperties.frozenRowCount",
          },
        },

        // Status dropdown on A2:A10000
        {
          setDataValidation: {
            range: statusColRange,
            rule: {
              condition: {
                type: "ONE_OF_LIST",
                values: [
                  { userEnteredValue: "Unresolved" },
                  { userEnteredValue: "Resolved"   },
                  { userEnteredValue: "Ignored"    },
                ],
              },
              inputMessage: "Select status",
              strict:       true,
              showCustomUi: true,
            },
          },
        },

        // Unresolved → red background, white text
        {
          addConditionalFormatRule: {
            rule: {
              ranges: [dataRange],
              booleanRule: {
                condition: {
                  type:   "CUSTOM_FORMULA",
                  values: [{ userEnteredValue: '=$A2="Unresolved"' }],
                },
                format: {
                  backgroundColor:  { red: 0.9, green: 0.2, blue: 0.2 },
                  textFormat:       { foregroundColor: { red: 1, green: 1, blue: 1 } },
                },
              },
            },
            index: 0,
          },
        },

        // Resolved → green background
        {
          addConditionalFormatRule: {
            rule: {
              ranges: [dataRange],
              booleanRule: {
                condition: {
                  type:   "CUSTOM_FORMULA",
                  values: [{ userEnteredValue: '=$A2="Resolved"' }],
                },
                format: {
                  backgroundColor: { red: 0.2, green: 0.8, blue: 0.2 },
                },
              },
            },
            index: 1,
          },
        },

        // Ignored → grey background
        {
          addConditionalFormatRule: {
            rule: {
              ranges: [dataRange],
              booleanRule: {
                condition: {
                  type:   "CUSTOM_FORMULA",
                  values: [{ userEnteredValue: '=$A2="Ignored"' }],
                },
                format: {
                  backgroundColor: { red: 0.8, green: 0.8, blue: 0.8 },
                },
              },
            },
            index: 2,
          },
        },
      ],
    },
  });

  // Step 3: write the frozen header row (values.update always targets A1)
  await sheets.spreadsheets.values.update({
    spreadsheetId,
    range:            `'${ERROR_SHEET_NAME}'!A1`,
    valueInputOption: "RAW",
    requestBody:      { values: [ERROR_HEADER] },
  });

  logger.info("[errorLogService] Errors sheet bootstrapped", { sheetId: newSheetId });
}

// ─── Date formatter ───────────────────────────────────────────────────────────

/**
 * @param {Date|null|undefined} date
 * @returns {string}  "28/05/2026 14:35 IST" or "Unknown"
 */
function formatErrorDate(date) {
  if (!(date instanceof Date) || isNaN(date.getTime())) return "Unknown";
  return (
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      day:      "2-digit",
      month:    "2-digit",
      year:     "numeric",
      hour:     "2-digit",
      minute:   "2-digit",
      hour12:   false,
    })
      .format(date)
      .replace(",", "") + " IST"
  );
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Log an invoice processing failure to the persistent "Errors" sheet.
 * Never throws — failures fall back to logger.error only.
 *
 * @param {{
 *   spreadsheetId?:  string,
 *   emailDate:       Date | null,
 *   supplierName:    string | null,
 *   invoiceNumber:   string | null,
 *   attachmentName:  string,
 *   errorType:       "AI_EXTRACTION_FAILED" | "TIMEOUT" | "SHEET_APPEND_FAILED" |
 *                    "NO_TABLE_DETECTED"    | "PARTIAL_EXTRACTION" |
 *                    "IMAP_FETCH_FAILED"    | "UNKNOWN_ERROR",
 *   errorDetail:     Error | string,
 *   partialData?:    object | null,
 * }} params
 * @returns {Promise<void>}
 */
export async function logInvoiceError(params) {
  try {
    const sheets        = await getSheetsApi();
    // Use caller-supplied spreadsheetId, falling back to env var for safety
    const spreadsheetId = params.spreadsheetId ?? process.env.MBZ_GOOGLE_SPREADSHEET_ID ?? process.env.GOOGLE_SPREADSHEET_ID;
    if (!spreadsheetId) throw new Error("spreadsheetId is not set and no fallback env var found");

    await ensureErrorSheet(sheets, spreadsheetId);

    // Build truncated error detail string
    const detailStr = (() => {
      const raw =
        params.errorDetail instanceof Error
          ? (params.errorDetail.stack ?? params.errorDetail.message)
          : String(params.errorDetail ?? "");
      const note = params.partialData
        ? ` [partialData: ${JSON.stringify(params.partialData).slice(0, 100)}]`
        : "";
      return (raw + note).slice(0, 500);
    })();

    const row = [
      "Unresolved",
      formatErrorDate(params.emailDate),
      params.supplierName  ?? "Unknown",
      params.invoiceNumber ?? "Unknown",
      params.attachmentName ?? "",
      params.errorType      ?? "UNKNOWN_ERROR",
      detailStr,
      "",   // Resolved At — blank; staff fills manually
    ];

    await sheets.spreadsheets.values.append({
      spreadsheetId,
      range:            `'${ERROR_SHEET_NAME}'!A1`,
      valueInputOption: "RAW",
      insertDataOption: "INSERT_ROWS",
      requestBody:      { values: [row] },
    });

    logger.info("[errorLogService] error logged to sheet", {
      attachmentName: params.attachmentName,
      errorType:      params.errorType,
    });
  } catch (err) {
    // Fallback only — never re-throw; the main cycle must not be blocked
    logger.error("[errorLogService] failed to write to error sheet (falling back to log only)", err, {
      attachmentName: params?.attachmentName,
      errorType:      params?.errorType,
    });
  }
}
