#!/usr/bin/env node
/**
 * get_token.js
 * One-time OAuth2 helper to mint a fresh Gmail refresh token for an account.
 *
 * Usage:
 *   node get_token.js mbz   # uses MBZ_GMAIL_CLIENT_ID / MBZ_GMAIL_CLIENT_SECRET / MBZ_IMAP_USER
 *   node get_token.js bb    # uses BB_GMAIL_CLIENT_ID / BB_GMAIL_CLIENT_SECRET / BB_IMAP_USER
 *
 * Opens a consent URL (sign in as the matching mailbox address), then
 * catches the redirect on a local server and prints the new refresh token.
 */
import "dotenv/config";
import http from "node:http";
import { google } from "googleapis";
import { exec } from "node:child_process";

const account = process.argv[2];
if (!account || !["mbz", "bb"].includes(account)) {
  console.error("Usage: node get_token.js <mbz|bb>");
  process.exit(1);
}

const PREFIX = account.toUpperCase();
const clientId = process.env[`${PREFIX}_GMAIL_CLIENT_ID`];
const clientSecret = process.env[`${PREFIX}_GMAIL_CLIENT_SECRET`];
const imapUser = process.env[`${PREFIX}_IMAP_USER`];

if (!clientId || !clientSecret) {
  console.error(`Missing ${PREFIX}_GMAIL_CLIENT_ID / ${PREFIX}_GMAIL_CLIENT_SECRET in .env`);
  process.exit(1);
}

const PORT = 53682;
const redirectUri = `http://localhost:${PORT}`;
const oauth2Client = new google.auth.OAuth2(clientId, clientSecret, redirectUri);

const authUrl = oauth2Client.generateAuthUrl({
  access_type: "offline",
  prompt: "consent",
  scope: ["https://mail.google.com/"],
  login_hint: imapUser,
});

const server = http.createServer(async (req, res) => {
  if (!req.url.startsWith("/")) return;
  const url = new URL(req.url, redirectUri);
  const code = url.searchParams.get("code");
  if (!code) {
    res.writeHead(400).end("No code in callback");
    return;
  }
  res.writeHead(200, { "Content-Type": "text/plain" }).end(
    "Authorization received — you can close this tab and return to the terminal."
  );
  server.close();

  try {
    const { tokens } = await oauth2Client.getToken(code);
    console.log("\n=== Success ===");
    console.log(`Account:       ${imapUser}`);
    console.log(`Refresh token: ${tokens.refresh_token}`);
    if (!tokens.refresh_token) {
      console.log(
        "\nNo refresh_token returned — this usually means the account already has a live grant. " +
        "Revoke the app's access at https://myaccount.google.com/permissions for " + imapUser +
        " and re-run this script."
      );
    } else {
      console.log(`\nPaste this into .env as ${PREFIX}_GMAIL_REFRESH_TOKEN=<value above>`);
    }
  } catch (err) {
    console.error("Token exchange failed:", err.message);
  }
  process.exit(0);
});

server.listen(PORT, () => {
  console.log(`Sign in as ${imapUser} at this URL:\n`);
  console.log(authUrl);
  console.log(`\nWaiting for redirect on ${redirectUri} ...`);
  const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "start" : "xdg-open";
  exec(`${opener} "${authUrl}"`);
});
