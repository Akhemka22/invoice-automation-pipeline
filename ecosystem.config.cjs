/**
 * ecosystem.config.cjs
 * PM2 process configuration for the Purchase Ingestion Engine.
 *
 * Deploy:
 *   pm2 start ecosystem.config.cjs
 *   pm2 save
 *   pm2 startup   # prints system-specific command; run it as root/sudo
 *
 * Log rotation (install once):
 *   pm2 install pm2-logrotate
 *   pm2 set pm2-logrotate:max_size 50M
 *   pm2 set pm2-logrotate:retain 7
 *   pm2 set pm2-logrotate:compress true
 *
 * Environments:
 *   pm2 start ecosystem.config.cjs                  # production
 *   pm2 start ecosystem.config.cjs --env development # dev (debug logs, fast poll)
 *
 * IMPORTANT: Never put secrets here.
 * IMAP_PASS, OPENAI_API_KEY, GOOGLE_SERVICE_ACCOUNT_JSON must stay in .env,
 * which is loaded automatically by the app via "import dotenv/config".
 */

module.exports = {
  apps: [
    {
      // ── Identity ──────────────────────────────────────────────────────────
      name:   "purchase-ingestion-engine",
      script: "src/app.js",

      // Node.js interpreter — no extra flags needed for Node v20 ESM
      interpreter:      "node",
      interpreter_args: "",

      // ── Concurrency ───────────────────────────────────────────────────────
      // Single instance only. The IMAP poller is NOT designed for clustering.
      // Running two workers against the same mailbox causes duplicate processing.
      instances:  1,
      exec_mode:  "fork",

      // ── Restart policy ────────────────────────────────────────────────────
      autorestart:   true,
      watch:         false,       // NEVER enable watch in production
      max_restarts:  10,          // max restarts in the restart_delay window
      min_uptime:    "10s",       // must stay alive 10s to count as successful start
      restart_delay: 5000,        // wait 5 s between crash restarts

      // ── Memory guard ──────────────────────────────────────────────────────
      // Peak memory: ~60 MB (base Node + one 20 MB PDF in-flight as base64)
      // 256 MB gives 4× headroom before triggering a restart.
      max_memory_restart: "256M",

      // ── Logging ───────────────────────────────────────────────────────────
      // The app itself writes structured JSON to stdout/stderr (logger.js).
      // PM2 captures those streams and writes them to the files below.
      // pm2-logrotate handles rotation; see install commands above.
      out_file:         "./logs/pm2-out.log",
      error_file:       "./logs/pm2-err.log",
      merge_logs:       false,                       // keep stdout and stderr separate
      log_date_format:  "YYYY-MM-DD HH:mm:ss Z",
      time:             true,

      // ── Environment: production (default) ────────────────────────────────
      // Secrets (IMAP_PASS, OPENAI_API_KEY, etc.) come from .env — do NOT add them here.
      env: {
        NODE_ENV:        "production",
        LOG_LEVEL:       "info",
        LOG_TO_FILE:     "true",
        LOG_FILE:        "./logs/app.log",
        ACTIVE_ACCOUNTS: "",   // empty = all accounts with valid credentials
      },

      // ── Environment: development ──────────────────────────────────────────
      env_development: {
        NODE_ENV:               "development",
        LOG_LEVEL:              "debug",
        LOG_TO_FILE:            "false",
        IMAP_POLL_INTERVAL_MS:  "10000",   // 10 s for fast iteration
      },

      // ── Environment: MBZ only (BB stays stopped) ──────────────────────────
      // Usage: pm2 start ecosystem.config.cjs --env mbz_only --only purchase-ingestion-engine
      //        pm2 restart purchase-ingestion-engine --env mbz_only --update-env
      env_mbz_only: {
        NODE_ENV:        "production",
        LOG_LEVEL:       "info",
        LOG_TO_FILE:     "true",
        LOG_FILE:        "./logs/app.log",
        ACTIVE_ACCOUNTS: "MBZ",
      },
    },
    // ── Upload web server ─────────────────────────────────────────────────────
    {
      name:   "pie-upload",
      script: "src/uploadServer.js",

      interpreter:      "node",
      interpreter_args: "",

      instances:  1,
      exec_mode:  "fork",

      autorestart:   true,
      watch:         false,
      max_restarts:  10,
      min_uptime:    "5s",
      restart_delay: 3000,

      max_memory_restart: "128M",

      out_file:        "./logs/pm2-upload-out.log",
      error_file:      "./logs/pm2-upload-err.log",
      merge_logs:      false,
      log_date_format: "YYYY-MM-DD HH:mm:ss Z",
      time:            true,

      env: {
        NODE_ENV:    "production",
        LOG_LEVEL:   "info",
        LOG_TO_FILE: "true",
        LOG_FILE:    "./logs/app-upload.log",
      },
    },
  ],
};
