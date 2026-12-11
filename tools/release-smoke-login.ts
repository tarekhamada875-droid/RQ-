/**
 * Post-deploy login smoke (PR G, 2026-12-12) — the tripwire that would have
 * caught the fast-PIN login outage (PR #1064).
 *
 * The health/version/commit checks prove the Worker is up and serving the
 * right build. They do NOT prove login works. This helper runs a REAL PIN
 * login against the live Worker and fails the gate if it doesn't. After
 * this PR, every production deploy must prove a real login or the gate
 * fails.
 *
 * Sequence:
 *   Step A — POST /api/auth/device-session to mint an inert worker bootstrap
 *            token (no auth required; returns uid + token).
 *   Step B — POST /api/auth/verify-pin with the bootstrap token + admin PIN.
 *            Expect 200 + success + role + sessionToken.
 *   Step C — POST /api/auth/release-admin-session (non-blocking cleanup) to
 *            release the claimed session. Failure here logs [WARN] and
 *            continues — the gate is the LOGIN, not the cleanup.
 *
 * Retry policy: retry ONLY network-level errors (fetch throws — connection
 * refused/timeout). NEVER retry on an HTTP response — a wrong PIN or a 500
 * will not fix itself.
 *
 * Redaction: the PIN, the bootstrap token, and the session token are NEVER
 * logged. Only HTTP status codes and error codes appear in output.
 */

/** A fetch implementation matching the global fetch signature. */
export type FetchImpl = typeof fetch;

export interface LoginSmokeOptions {
  baseUrl: string;
  adminPin: string;
  /** Milliseconds to sleep between network-level retries. */
  retryDelayMs: number;
  /** Max attempts for network-level retries (1 = no retry). */
  maxNetworkRetries: number;
  /** Injectable fetch for testing. Defaults to global fetch. */
  fetchImpl?: FetchImpl;
  /** Injectable sleep for testing. Defaults to setTimeout. */
  sleepImpl?: (ms: number) => Promise<void>;
  /** Injectable clock for the session-id timestamp. Defaults to Date.now. */
  nowImpl?: () => number;
}

export interface LoginSmokeResult {
  ok: boolean;
  failReason?: string;
  warnings: string[];
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Builds a session ID that satisfies isValidSessionId (8–128 chars,
 * alphanumeric + hyphen/underscore). Format: `smoke-<timestamp>-<hex>`.
 */
export function buildSmokeSessionId(now: number): string {
  const random = new Uint8Array(4);
  crypto.getRandomValues(random);
  const suffix = Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('');
  return `smoke-${now}-${suffix}`;
}

interface DeviceSessionResponse {
  success: boolean;
  uid?: string;
  token?: string;
  error?: string;
}

interface VerifyPinResponse {
  success: boolean;
  role?: string;
  sessionToken?: string;
  error?: string;
}

/**
 * Runs a network-level retry loop around a single fetch call. HTTP responses
 * (even 4xx/5xx) are returned immediately — only fetch-level rejections
 * (connection refused, timeout, DNS failure) are retried.
 */
async function fetchWithNetworkRetry(
  label: string,
  input: string,
  init: RequestInit,
  options: LoginSmokeOptions
): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleepImpl = options.sleepImpl ?? defaultSleep;
  let lastError: unknown = null;
  for (let attempt = 1; attempt <= options.maxNetworkRetries; attempt += 1) {
    try {
      return await fetchImpl(input, init);
    } catch (error) {
      lastError = error;
      if (attempt < options.maxNetworkRetries) {
        console.warn(`[WAIT] ${label} network error; retrying (attempt ${attempt}/${options.maxNetworkRetries})`);
        await sleepImpl(options.retryDelayMs);
      }
    }
  }
  throw lastError;
}

/**
 * Runs the full login smoke sequence. Returns `{ ok: true }` on success, or
 * `{ ok: false, failReason }` on failure. The caller decides whether to
 * exit(1). Cleanup failures are non-blocking and returned as warnings.
 */
export async function runLoginSmoke(options: LoginSmokeOptions): Promise<LoginSmokeResult> {
  const warnings: string[] = [];
  const now = options.nowImpl ?? Date.now;
  const sessionId = buildSmokeSessionId(now());

  // ── Step A: device-session bootstrap ──────────────────────────────────
  let bootstrapUid: string;
  let bootstrapToken: string;

  try {
    const response = await fetchWithNetworkRetry(
      'device-session',
      `${options.baseUrl}/api/auth/device-session`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId })
      },
      options
    );

    if (response.status !== 200) {
      const errorBody = await response.json().catch(() => null) as DeviceSessionResponse | null;
      const errorCode = errorBody?.error || 'UNKNOWN';
      return {
        ok: false,
        failReason: `post-deploy login smoke failed: device-session returned HTTP ${response.status} ${errorCode}`,
        warnings
      };
    }

    const body = await response.json().catch(() => null) as DeviceSessionResponse | null;
    if (!body?.success || !body.uid || !body.token) {
      return {
        ok: false,
        failReason: `post-deploy login smoke failed: device-session returned HTTP 200 but missing success/uid/token`,
        warnings
      };
    }
    bootstrapUid = body.uid;
    bootstrapToken = body.token;
  } catch (error) {
    return {
      ok: false,
      failReason: `post-deploy login smoke failed: device-session network error: ${error instanceof Error ? error.message : String(error)}`,
      warnings
    };
  }

  // ── Step B: verify-pin with the admin PIN ─────────────────────────────
  let sessionToken: string | undefined;
  try {
    const response = await fetchWithNetworkRetry(
      'verify-pin',
      `${options.baseUrl}/api/auth/verify-pin`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${bootstrapToken}`
        },
        body: JSON.stringify({ uid: bootstrapUid, sessionId, pin: options.adminPin })
      },
      options
    );

    if (response.status !== 200) {
      const errorBody = await response.json().catch(() => null) as VerifyPinResponse | null;
      const errorCode = errorBody?.error || 'UNKNOWN';
      return {
        ok: false,
        failReason: `post-deploy login smoke failed: verify-pin returned HTTP ${response.status} ${errorCode}`,
        warnings
      };
    }

    const body = await response.json().catch(() => null) as VerifyPinResponse | null;
    if (!body?.success || !body.role || !body.sessionToken) {
      return {
        ok: false,
        failReason: `post-deploy login smoke failed: verify-pin returned HTTP 200 but missing success/role/sessionToken`,
        warnings
      };
    }
    sessionToken = body.sessionToken;
  } catch (error) {
    return {
      ok: false,
      failReason: `post-deploy login smoke failed: verify-pin network error: ${error instanceof Error ? error.message : String(error)}`,
      warnings
    };
  }

  // ── Step C: release the claimed admin session (non-blocking cleanup) ─
  try {
    const response = await fetchWithNetworkRetry(
      'release-admin-session',
      `${options.baseUrl}/api/auth/release-admin-session`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${sessionToken}`
        },
        body: JSON.stringify({ uid: bootstrapUid, sessionId })
      },
      options
    );

    if (response.status !== 200) {
      const errorBody = await response.json().catch(() => null) as { error?: string } | null;
      const errorCode = errorBody?.error || 'UNKNOWN';
      warnings.push(`session cleanup returned HTTP ${response.status} ${errorCode} (non-blocking)`);
    }
  } catch (error) {
    warnings.push(`session cleanup network error (non-blocking): ${error instanceof Error ? error.message : String(error)}`);
  }

  return { ok: true, warnings };
}
