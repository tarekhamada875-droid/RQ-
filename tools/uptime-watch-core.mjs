/**
 * Uptime Watch probe core — the pure logic behind the scheduled production
 * health probe. tools/uptime-watch.mjs is the thin CLI shell that wires this
 * module to the real network, the real environment, and the real exit codes;
 * server/__tests__/uptimeWatch.test.ts drives THIS module directly with an
 * injected fetch, so the whole verdict contract is regression-tested without
 * spawning child processes or touching the network.
 *
 * The health-body contract mirrors tools/release-smoke-contract.ts (one
 * contract, two runtimes: the workflow runs plain `node`, which cannot import
 * the repo's TypeScript):
 *   - HTTP 2xx, status === 'ok', adminSdk !== false, version non-empty and
 *     not 'unknown'
 *   - PLUS, unlike the deploy-time smoke (which compares against an expected
 *     SHA), a scheduled probe has no expected value, so PRESENCE of a full
 *     40-char lowercase commitSha is the check — 'unknown' means a deploy
 *     lost the WORKER_COMMIT_SHA var and fails closed (the #1185/#1189
 *     incident class).
 */

import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';

const DEFAULT_WORKER_URL = 'https://rq.tarekhamada875.workers.dev';
const DEFAULT_FRONTEND_URL = 'https://rq-acg.pages.dev';
const DEFAULT_ATTEMPTS = 3;
const DEFAULT_RETRY_DELAY_MS = 15000;
const DEFAULT_TIMEOUT_MS = 10000;

const GIT_COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

export function isHealthyHealthBody(body) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return false;
  const health = body;
  return (
    health.status === 'ok' &&
    health.adminSdk !== false &&
    typeof health.version === 'string' &&
    health.version.trim().length > 0 &&
    health.version.toLowerCase() !== 'unknown'
  );
}

export function isDeployedCommitSha(value) {
  return typeof value === 'string' && GIT_COMMIT_SHA_PATTERN.test(value);
}

export function truncate(value, max = 140) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string') return String(text);
  return text.length > max ? `${text.slice(0, max)}...` : text;
}

export function parseArgs(argv, env = process.env) {
  const values = {};
  for (let index = 0; index < argv.length; index += 1) {
    const match = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[index]);
    if (!match) throw new Error(`Unexpected argument: ${argv[index]}`);
    let value = match[2];
    if (value === undefined) {
      value = argv[index + 1];
      if (value === undefined) throw new Error(`Missing value for ${argv[index]}`);
      index += 1;
    }
    values[match[1]] = value;
  }

  const workerUrl = (values['worker-url'] ?? env.WORKER_URL ?? DEFAULT_WORKER_URL).replace(/\/+$/, '');
  const frontendUrl = (values['frontend-url'] ?? env.FRONTEND_URL ?? DEFAULT_FRONTEND_URL).replace(/\/+$/, '');
  const attempts = Math.max(1, Number.parseInt(values.attempts ?? env.ATTEMPTS ?? '', 10) || DEFAULT_ATTEMPTS);
  const retryDelayMs = Math.max(0, Number.parseInt(values['retry-delay-ms'] ?? env.RETRY_DELAY_MS ?? '', 10) || DEFAULT_RETRY_DELAY_MS);
  const timeoutMs = Math.max(1, Number.parseInt(values['timeout-ms'] ?? env.TIMEOUT_MS ?? '', 10) || DEFAULT_TIMEOUT_MS);

  for (const url of [workerUrl, frontendUrl]) {
    if (!/^https?:\/\//.test(url)) throw new Error(`URL must start with http(s):// — got ${url}`);
  }
  return { workerUrl, frontendUrl, attempts, retryDelayMs, timeoutMs };
}

export function describeWorkerResponse(response, body) {
  if (!response.ok) return { healthy: false, reason: `HTTP ${response.status}` };
  if (!isHealthyHealthBody(body)) {
    return { healthy: false, reason: 'health body failed the contract (non-JSON, or missing status/version fields)' };
  }
  if (!isDeployedCommitSha(body.commitSha)) {
    return {
      healthy: false,
      reason: `commitSha "${truncate(body.commitSha)}" is not a deployed SHA (deploy lost the WORKER_COMMIT_SHA var?)`,
    };
  }
  return { healthy: true, detail: `commitSha ${body.commitSha}` };
}

export function describeFrontendResponse(response) {
  if (!response.ok) return { healthy: false, reason: `HTTP ${response.status}` };
  return { healthy: true, detail: `HTTP ${response.status}` };
}

/**
 * One target, up to `attempts` tries, sleeping `retryDelayMs` between tries.
 * `fetchImpl` is injectable so tests drive flaky/failing sequences without a
 * network; `logImpl` collects per-attempt diagnostics.
 *
 * @param {string} label
 * @param {string} url
 * @param {(response: {ok: boolean, status: number}, body: unknown) => {healthy: boolean, reason?: string, detail?: string}} validate
 * @param {boolean} parseBody
 * @param {{attempts: number, retryDelayMs: number, timeoutMs: number}} config
 * @param {(url: string, init: {headers: Record<string, string>, redirect: string, signal: AbortSignal}) => Promise<{ok: boolean, status: number, json: () => Promise<unknown>}>} fetchImpl
 * @param {(line: string) => void} [logImpl]
 * @returns {Promise<{ok: boolean, detail?: string, reason?: string}>}
 */
export async function probeTarget(label, url, validate, parseBody, config, fetchImpl, logImpl = () => {}) {
  const { attempts, retryDelayMs, timeoutMs } = config;
  let lastReason = 'no attempts made';
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let outcome;
    try {
      const response = await fetchImpl(url, {
        headers: { Accept: 'application/json' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = parseBody ? await response.json().catch(() => undefined) : undefined;
      outcome = validate(response, body);
    } catch (error) {
      const reason = error?.name === 'TimeoutError'
        ? `timed out after ${timeoutMs}ms`
        : truncate(error?.message || String(error));
      outcome = { healthy: false, reason };
    }
    if (outcome.healthy) {
      if (attempt > 1) logImpl(`[uptime-watch]   ${label}: recovered on attempt ${attempt}/${attempts}`);
      return { ok: true, detail: outcome.detail };
    }
    lastReason = outcome.reason;
    logImpl(`[uptime-watch]   ${label} attempt ${attempt}/${attempts} failed: ${outcome.reason}`);
    if (attempt < attempts) await sleep(retryDelayMs);
  }
  return { ok: false, reason: `failed all ${attempts} attempts (last: ${lastReason})` };
}

export function buildSummary(worker, frontend) {
  const healthy = worker.ok && frontend.ok;
  const summary = healthy
    ? `HEALTHY worker (${worker.detail}); frontend (${frontend.detail})`
    : `UNHEALTHY${worker.ok ? '' : ` worker: ${worker.reason}`};${frontend.ok ? '' : ` frontend: ${frontend.reason}`}`;
  return { healthy, summary };
}

/**
 * Writes the GitHub Actions step outputs consumed by the workflow's
 * incident-issue steps. Called on BOTH the healthy and the unhealthy path,
 * before the exit, so the verdict is always available.
 */
export function writeGithubOutput(githubOutputPath, healthy, summary) {
  appendFileSync(githubOutputPath, `healthy=${healthy ? 'true' : 'false'}\nsummary=${summary}\n`);
}

export const UPTIME_WATCH_DEFAULTS = {
  workerUrl: DEFAULT_WORKER_URL,
  frontendUrl: DEFAULT_FRONTEND_URL,
  attempts: DEFAULT_ATTEMPTS,
  retryDelayMs: DEFAULT_RETRY_DELAY_MS,
  timeoutMs: DEFAULT_TIMEOUT_MS,
};
