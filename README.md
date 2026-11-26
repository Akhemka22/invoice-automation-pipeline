# Invoice Automation Pipeline

An AI document router that reads supplier invoices from email (or a web upload), extracts the line-item table, and writes clean, structured rows into Google Sheets, ready for accountants to verify and paste into the ERP.

## Problem

Accountants at the 2 branches of a readymade-garments business were manually typing **~30,000 supplier invoices a year** into the ERP, at **7–8 minutes each**. Invoices arrived in **100+ different supplier formats**: text-layer PDFs, scanned PDFs and phone photos. Manual entry was slow and caused errors.

## Key insight

The bottleneck was **inconsistent input formats**, not extraction. One branch received invoices as hard copies, the other by email. Moving the hard-copy branch to **email-based intake** meant both branches could run on **one pipeline**, and the remaining problem became routing each format to the right extractor.

## How it works

1. **Intake.** One Gmail / Google Workspace mailbox per branch is polled over IMAP (OAuth2). PDF and image attachments are pulled from unread emails. A password-protected web upload page feeds the same pipeline for ad-hoc files.
2. **Routing.** The router checks each file's real type from its magic bytes, not the email header, and classifies it:
   - **Text-layer PDF.** `pdfplumber` (a Python subprocess) detects the table using several strategies, drops phantom columns and outputs tab-delimited text. **GPT-4o-mini** turns that text into JSON under a strict JSON schema.
   - **Scanned PDF or photo.** **Claude Haiku 4.5 vision** reads the table directly from the image or PDF.
   - **Fallback.** If a PDF has too little text (under 100 characters) or the GPT step fails, it is re-routed to Claude vision.
3. **Validation.** Every row must have the same number of columns as the header. Mismatched or empty extractions are not written to the main sheet. They go to an **Errors** tab for human review.
4. **Output.** Each branch has its own Google Sheet. Every day gets a new tab (`Invoices_YYYY-MM-DD`), and each invoice is written as one formatted block:
   - a header row with a **Status** dropdown (Pending / Done / Issue), the invoice number and the supplier name
   - the line items in the supplier's own column order, with thousands separators stripped from numbers so rows paste cleanly into the ERP
   - a `SUM` total row, so the total can be checked against the paper invoice

```mermaid
flowchart LR
    A[Branch mailboxes<br/>IMAP + OAuth2] --> R{Router<br/>magic-byte type check}
    U[Web upload page] --> R
    R -->|image| C[Claude Haiku 4.5<br/>vision]
    R -->|PDF| P[pdfplumber<br/>table to TSV]
    P -->|text layer| G[GPT-4o-mini<br/>strict JSON schema]
    P -->|scanned / no text| C
    G -->|failure| C
    G --> V[Validate<br/>column counts]
    C --> V
    V -->|ok| S[(Google Sheets<br/>daily tab per branch)]
    V -->|mismatch / empty| E[(Errors tab)]
    S --> ERP[Accountant verifies<br/>and pastes into ERP]
```

### Reliability details

- **Order preserved.** AI calls for a multi-attachment email run in parallel, but results are written in the original attachment order (a bucket-and-drain pattern). Sheet writes are serialized.
- **At-least-once.** An email is marked as read only after all its attachments are processed, so failures are retried on the next poll.
- **Retries.** Exponential backoff with jitter on 429/5xx and network errors. Auth errors fail fast.
- **Never crashes on one bad invoice.** Extraction errors are caught and logged to the Errors tab, and the worker keeps polling. PM2 keeps both processes alive.

## Result

- About **2 minutes per invoice**, down from 7–8 (**≈70% faster**)
- An estimated **2,500+ accountant-hours saved per year**
- **Fewer manual-entry errors**
- Used by **6 accountants across 2 branches**

## Tech stack

| Layer | Tools |
|---|---|
| Runtime | Node.js 20+ (ESM), Python 3 |
| Text PDFs | `pdfplumber` + OpenAI **GPT-4o-mini** (structured outputs) |
| Scans and photos | Anthropic **Claude Haiku 4.5** (vision, PDF document input) |
| Intake | Gmail IMAP (`imap`, `mailparser`) with OAuth2 / XOAUTH2 |
| Output | Google Sheets API v4 (`googleapis`, service account) |
| Web upload | Express 5 + Multer |
| Ops | `p-limit` concurrency control, PM2 |

## Project structure

```
src/
  app.js                  Entry point: one IMAP watcher per branch, ordered appends
  imapClient.js           IMAP polling + OAuth2 token refresh, attachment extraction
  extractionRouter.js     Router: magic-byte detection, pdfplumber, GPT-4o-mini, Claude vision
  googleSheetsService.js  Daily tab creation, invoice block append, formatting, totals
  errorLogService.js      Writes failures to an "Errors" tab with status tracking
  uploadServer.js         Express upload server (same pipeline as email)
  logger.js               Structured JSON logging
  utils/retry.js          Exponential backoff with jitter, error classification
  openaiService.js        Earlier GPT-4o vision-only extractor (superseded by the router)
extract_text.py           pdfplumber table extraction → tab-delimited text
extract_tables.py         Earlier pdfplumber prototype (not used by the router)
get_token.js              One-time helper to mint a Gmail OAuth2 refresh token
public/index.html         Upload UI
ecosystem.config.cjs      PM2 config (worker + upload server)
samples/                  Fictional sample invoice and its expected outputs
```

## Setup

**Prerequisites:** Node.js 20+, Python 3.9+, a Google Cloud project, an OpenAI API key and an Anthropic API key.

```bash
git clone https://github.com/Akhemka22/invoice-automation-pipeline.git
cd invoice-automation-pipeline
npm install
pip install -r requirements.txt
cp .env.example .env        # then fill in your own values
```

### Google Cloud setup

1. In [Google Cloud Console](https://console.cloud.google.com/), create a project and enable the **Google Sheets API** and the **Gmail API**.
2. **Sheets access (service account):**
   - Create a service account and download its JSON key to `credentials/google-service-account.json`. This path is git-ignored.
   - Create one Google Sheet per branch and share each with the service account's `client_email` as **Editor**.
   - Copy each spreadsheet ID from its URL (`docs.google.com/spreadsheets/d/<ID>/edit`) into `MBZ_GOOGLE_SPREADSHEET_ID` / `BB_GOOGLE_SPREADSHEET_ID`.
3. **Mailbox access (OAuth2):**
   - Configure the OAuth consent screen.
   - Create an OAuth client of type **Desktop app** and put its client ID and secret into `.env`.
   - Mint a refresh token for each mailbox:
     ```bash
     node get_token.js mbz   # sign in as the branch-1 mailbox
     node get_token.js bb    # sign in as the branch-2 mailbox
     ```
     Paste each printed refresh token into `.env`.

The two account prefixes, `MBZ` and `BB`, are just branch codes. Mailboxes whose credentials are missing are skipped automatically.

## Usage

```bash
npm start              # email watcher: polls each mailbox and writes to its sheet
npm run upload         # web upload UI on http://localhost:3001
```

To run both processes in production under PM2:

```bash
pm2 start ecosystem.config.cjs
pm2 save
```

### Try it with the sample

```bash
# See what pdfplumber hands to GPT-4o-mini
python3 extract_text.py samples/fake-invoice-text-layer.pdf
```

You can also upload `samples/fake-invoice-text-layer.pdf` through the web UI. The expected outputs are in `samples/`:

- `fake-invoice.pdfplumber.txt`: the tab-delimited text produced by `extract_text.py`
- `fake-invoice.extracted.json`: the structured JSON the AI step returns

## Privacy note

Real supplier invoices, Google Sheet IDs, mailbox addresses, logs and all credentials are **excluded from this repository**. Everything in `samples/` is fictional. Configuration is read only from environment variables (see `.env.example`).

---

Built by **Arpit Khemka**: [linkedin.com/in/arpit-khemka](https://www.linkedin.com/in/arpit-khemka)
