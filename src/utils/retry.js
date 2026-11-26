/**
 * retry.js
 * Generic exponential-backoff retry utility with full jitter.
 * Used by openaiService and googleSheetsService.
 *
 * Public API
 * ──────────
 *   withRetry(fn, options?) → Promise<T>
 *
 * Error classification
 * ────────────────────
 *   Retryable  : 408, 429, 500, 502, 503, 504 | ECONNRESET, ETIMEDOUT, EPIPE
 *   FATAL      : 401 (auth) — re-thrown immediately; caller must exit
 *   SKIPPABLE  : 400, 403 (non-quota), 404 — re-thrown immediately; caller skips
 *   quotaExceeded 403 : treated as 429 (retryable)
 */

import logger from "../logger.js";

// ─── Retryable HTTP status codes ─────────────────────────────────────────────

const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

/**
 * Network-level error codes that are always retryable.
 * @type {Set<string>}
 */
const RETRYABLE_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE", "ECONNREFUSED"]);

// ─── Error classification helpers ────────────────────────────────────────────

/**
 * Returns true if the error looks like a Google Sheets quotaExceeded 403.
 * Those behave like 429s and should be retried.
 *
 * @param {Error & { code?: number; errors?: Array<{reason?: string}> }} err
 * @returns {boolean}
 */
function isGoogleQuotaExceeded(err) {
  if (err?.code !== 403) return false;
  const errors = err?.errors ?? err?.response?.data?.error?.errors ?? [];
  return errors.some((e) => e?.reason === "quotaExceeded" || e?.reason === "userRateLimitExceeded");
}

/**
 * Default retryability check.
 * Returns true  → retry this error (transient)
 * Returns false → do NOT retry; caller decides fatal vs skippable
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isRetryableError(err) {
  if (!(err instanceof Error)) return false;

  const e = /** @type {any} */ (err);

  // Network-level codes (ECONNRESET etc.)
  if (e.code && typeof e.code === "string" && RETRYABLE_CODES.has(e.code)) return true;

  // HTTP status codes (OpenAI SDK uses .status; googleapis uses .code as number)
  const status = e.status ?? (typeof e.code === "number" ? e.code : undefined);
  if (status != null) {
    if (RETRYABLE_STATUS.has(status)) return true;
    if (isGoogleQuotaExceeded(e)) return true;      // 403 quotaExceeded → retryable
    return false;                                     // all other HTTP statuses → not retried
  }

  // Generic network timeouts thrown by the OpenAI SDK
  if (e.name === "APIConnectionTimeoutError" || e.name === "APIConnectionError") return true;

  return false;
}

/**
 * Returns true if this error is a fatal credential failure.
 * Callers should call process.exit(1) when this returns true.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isFatalError(err) {
  const e = /** @type {any} */ (err);
  const status = e?.status ?? (typeof e?.code === "number" ? e.code : undefined);
  if (status === 401) return true;
  // IMAP AUTH failures have no status code — detect by message
  if (typeof e?.message === "string" && /auth/i.test(e.message) && /fail|invalid|denied/i.test(e.message)) {
    return true;
  }
  return false;
}

// ─── Backoff formula ─────────────────────────────────────────────────────────

/**
 * Full-jitter exponential backoff.
 * cap   = min(maxDelayMs, baseDelayMs × 2^(attempt−1))
 * delay = cap × random(0.5, 1.5)
 *
 * @param {number} attempt  1-based retry attempt number
 * @param {number} baseDelayMs
 * @param {number} maxDelayMs
 * @returns {number} milliseconds to sleep
 */
function computeDelay(attempt, baseDelayMs, maxDelayMs) {
  const cap = Math.min(maxDelayMs, baseDelayMs * Math.pow(2, attempt - 1));
  const jitter = cap * (0.5 + Math.random());      // 0.5× – 1.5×
  return Math.min(maxDelayMs, Math.round(jitter));
}

/** @param {number} ms */
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Execute `fn` with automatic retry on transient failures.
 *
 * @template T
 * @param {() => Promise<T>} fn             The async operation to attempt
 * @param {{
 *   maxAttempts?:  number,
 *   baseDelayMs?:  number,
 *   maxDelayMs?:   number,
 *   retryable?:    (err: unknown) => boolean,
 *   onRetry?:      (err: unknown, attempt: number, delayMs: number) => void,
 *   label?:        string,   // log prefix, e.g. "[openaiService]"
 * }} [options]
 * @returns {Promise<T>}
 * @throws The last error after all attempts are exhausted, or immediately if not retryable.
 */
export async function withRetry(fn, options = {}) {
  const {
    maxAttempts = Number(process.env.RETRY_MAX_ATTEMPTS ?? 3),
    baseDelayMs = Number(process.env.RETRY_BASE_DELAY_MS  ?? 1_000),
    maxDelayMs  = Number(process.env.RETRY_MAX_DELAY_MS   ?? 30_000),
    retryable   = isRetryableError,
    onRetry     = null,
    label       = "[withRetry]",
  } = options;

  let lastErr;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;

      // Fatal errors (auth failures) must propagate immediately — no point retrying
      if (isFatalError(err)) {
        logger.error(`${label} fatal error — not retrying`, err);
        throw err;
      }

      // Non-retryable errors (bad request, 404, parse failure, etc.) propagate immediately
      if (!retryable(err)) {
        logger.debug(`${label} non-retryable error on attempt ${attempt}`, {
          attempt,
          error: /** @type {any} */ (err)?.message,
        });
        throw err;
      }

      // Last attempt exhausted
      if (attempt === maxAttempts) {
        logger.error(`${label} all ${maxAttempts} attempts failed`, err, { attempts: maxAttempts });
        throw err;
      }

      // Retryable — compute backoff and sleep
      const delayMs = computeDelay(attempt, baseDelayMs, maxDelayMs);

      if (onRetry) {
        onRetry(err, attempt, delayMs);
      } else {
        logger.warn(`${label} attempt ${attempt}/${maxAttempts} failed, retrying in ${delayMs}ms`, {
          attempt,
          maxAttempts,
          delayMs,
          error: /** @type {any} */ (err)?.message,
          status: /** @type {any} */ (err)?.status ?? /** @type {any} */ (err)?.code,
        });
      }

      await sleep(delayMs);
    }
  }

  // Should never reach here, but satisfies TypeScript
  throw lastErr;
}
