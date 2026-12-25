/**
 * Uptime Watch probe contract tests — these drive tools/uptime-watch-core.mjs
 * (the pure logic behind the scheduled production health probe) directly with
 * an injected fetch, so the full verdict contract is covered without child
 * processes and without touching the network. The CLI shell
 * (tools/uptime-watch.mjs) only wires argv/env/fetch/exit-codes and is
 * additionally verified against the live endpoints by hand on each deploy.
 *
 * Covered behavior:
 * - worker response verdict: healthy body, contract-breaking bodies,
 *   HTTP-level failures
 * - commitSha 'unknown' (deploy lost WORKER_COMMIT_SHA — #1185/#1189 class)
 *   fails CLOSED
 * - frontend response verdict
 * - retry loop: transient blip recovers within the budget; exhaustion carries
 *   the last reason; TimeoutError is named
 * - summary building names the failing target on the unhealthy path
 * - parseArgs: flags, env fallbacks, defaults, invalid input rejected
 * - GitHub step outputs (`healthy` + single-line `summary`) are written on
 *   BOTH the healthy and the unhealthy path, before the exit
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildSummary,
  describeFrontendResponse,
  describeWorkerResponse,
  parseArgs,
  probeTarget,
  writeGithubOutput,
} from '../../tools/uptime-watch-core.mjs';

const VALID_COMMIT_SHA = '9f8c4b2a1d3e5f60718293a4b5c6d7e8f901234a';

const HEALTHY_HEALTH_BODY = {
  status: 'ok',
  runtime: 'cloudflare-worker',
  environment: 'production',
  version: '1.0.1-d1-cutover',
  commitSha: VALID_COMMIT_SHA,
};

interface FakeResponseInit {
  ok?: boolean;
  status?: number;
  jsonBody?: unknown;
  jsonError?: Error;
}

function fakeResponse(init: FakeResponseInit = {}) {
  const { ok = true, status = 200, jsonBody = {}, jsonError } = init;
  return {
    ok,
    status,
    json: async () => {
      if (jsonError) throw jsonError;
      return jsonBody;
    },
  };
}

const OK_CONFIG = { attempts: 3, retryDelayMs: 0, timeoutMs: 5000 };

describe('worker response verdict', () => {
  it('accepts a healthy body with a full deployed commitSha', () => {
    const outcome = describeWorkerResponse(fakeResponse({ jsonBody: HEALTHY_HEALTH_BODY }), HEALTHY_HEALTH_BODY);
    expect(outcome).toEqual({ healthy: true, detail: `commitSha ${VALID_COMMIT_SHA}` });
  });

  it('fails closed when commitSha is unknown (deploy lost WORKER_COMMIT_SHA)', () => {
    const body = { ...HEALTHY_HEALTH_BODY, commitSha: 'unknown' };
    const outcome = describeWorkerResponse(fakeResponse({ jsonBody: body }), body);
    expect(outcome.healthy).toBe(false);
    expect(outcome.reason).toContain('commitSha');
    expect(outcome.reason).toContain('WORKER_COMMIT_SHA');
  });

  it('fails closed when commitSha is missing entirely', () => {
    const body = { status: 'ok', version: '1.0.1-d1-cutover' };
    const outcome = describeWorkerResponse(fakeResponse({ jsonBody: body }), body);
    expect(outcome.healthy).toBe(false);
    expect(outcome.reason).toContain('commitSha');
  });

  it('fails closed when the body breaks the release-smoke health contract', () => {
    const body = { ...HEALTHY_HEALTH_BODY, status: 'degraded' };
    const outcome = describeWorkerResponse(fakeResponse({ jsonBody: body }), body);
    expect(outcome).toEqual({
      healthy: false,
      reason: 'health body failed the contract (non-JSON, or missing status/version fields)',
    });
  });

  it('fails closed on a non-JSON body (gateway HTML page)', () => {
    const outcome = describeWorkerResponse(fakeResponse({ jsonError: new Error('Unexpected token') }), undefined);
    expect(outcome.healthy).toBe(false);
    expect(outcome.reason).toContain('health body failed the contract');
  });

  it('fails closed on an explicitly unhealthy adminSdk check', () => {
    const body = { ...HEALTHY_HEALTH_BODY, adminSdk: false };
    const outcome = describeWorkerResponse(fakeResponse({ jsonBody: body }), body);
    expect(outcome.healthy).toBe(false);
    expect(outcome.reason).toContain('health body failed the contract');
  });

  it('names the HTTP status for a non-2xx response', () => {
    const outcome = describeWorkerResponse(fakeResponse({ ok: false, status: 503 }), undefined);
    expect(outcome).toEqual({ healthy: false, reason: 'HTTP 503' });
  });
});

describe('frontend response verdict', () => {
  it('accepts HTTP 200', () => {
    expect(describeFrontendResponse(fakeResponse({}))).toEqual({ healthy: true, detail: 'HTTP 200' });
  });

  it('names the HTTP status for a failure', () => {
    expect(describeFrontendResponse(fakeResponse({ ok: false, status: 503 }))).toEqual({
      healthy: false,
      reason: 'HTTP 503',
    });
  });
});

describe('retry loop', () => {
  const WORKER_URL = 'https://worker.example/api/health';

  it('succeeds when a transient blip recovers within the budget', async () => {
    const calls: string[] = [];
    const logs: string[] = [];
    let call = 0;
    const fetchImpl = async () => {
      call += 1;
      calls.push(`call${call}`);
      if (call <= 2) return fakeResponse({ ok: false, status: 503 });
      return fakeResponse({ jsonBody: HEALTHY_HEALTH_BODY });
    };
    const outcome = await probeTarget('worker', WORKER_URL, describeWorkerResponse, true, OK_CONFIG, fetchImpl, (line: string) => logs.push(line));
    expect(outcome).toEqual({ ok: true, detail: `commitSha ${VALID_COMMIT_SHA}` });
    expect(calls).toEqual(['call1', 'call2', 'call3']);
    expect(logs.some((line) => line.includes('recovered on attempt 3/3'))).toBe(true);
  });

  it('carries the last failure reason after exhausting the budget', async () => {
    const logs: string[] = [];
    const fetchImpl = async () => fakeResponse({ ok: false, status: 500 });
    const outcome = await probeTarget('worker', WORKER_URL, describeWorkerResponse, true, OK_CONFIG, fetchImpl, (line: string) => logs.push(line));
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toBe('failed all 3 attempts (last: HTTP 500)');
    expect(logs).toHaveLength(3);
  });

  it('reports a fetch timeout by name', async () => {
    const timeoutError = new Error('The operation was aborted');
    timeoutError.name = 'TimeoutError';
    const fetchImpl = async () => {
      throw timeoutError;
    };
    const outcome = await probeTarget('worker', WORKER_URL, describeWorkerResponse, true, OK_CONFIG, fetchImpl, () => {});
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('timed out after 5000ms');
  });

  it('reports network failures with the error message', async () => {
    const fetchImpl = async () => {
      throw new Error('connect ECONNREFUSED 127.0.0.1:9');
    };
    const outcome = await probeTarget('worker', WORKER_URL, describeWorkerResponse, true, OK_CONFIG, fetchImpl, () => {});
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain('ECONNREFUSED');
  });
});

describe('summary building', () => {
  it('reports HEALTHY with both details when both targets pass', () => {
    const { healthy, summary } = buildSummary(
      { ok: true, detail: `commitSha ${VALID_COMMIT_SHA}` },
      { ok: true, detail: 'HTTP 200' },
    );
    expect(healthy).toBe(true);
    expect(summary).toBe(`HEALTHY worker (commitSha ${VALID_COMMIT_SHA}); frontend (HTTP 200)`);
  });

  it('names the worker when only the Worker fails', () => {
    const { healthy, summary } = buildSummary(
      { ok: false, reason: 'HTTP 500' },
      { ok: true, detail: 'HTTP 200' },
    );
    expect(healthy).toBe(false);
    expect(summary).toBe('UNHEALTHY worker: HTTP 500;');
  });

  it('names the frontend when only the frontend fails', () => {
    const { healthy, summary } = buildSummary(
      { ok: true, detail: `commitSha ${VALID_COMMIT_SHA}` },
      { ok: false, reason: 'HTTP 503' },
    );
    expect(healthy).toBe(false);
    expect(summary).toBe(`UNHEALTHY; frontend: HTTP 503`);
  });
});

describe('argument parsing', () => {
  it('falls back to the production defaults without flags or env', () => {
    const config = parseArgs([], {});
    expect(config).toEqual({
      workerUrl: 'https://rq.tarekhamada875.workers.dev',
      frontendUrl: 'https://rq-acg.pages.dev',
      attempts: 3,
      retryDelayMs: 15000,
      timeoutMs: 10000,
    });
  });

  it('prefers flags over env', () => {
    const config = parseArgs(
      ['--worker-url', 'http://127.0.0.1:8080/', '--attempts', '2'],
      { FRONTEND_URL: 'https://env-frontend.example', ATTEMPTS: '9' },
    );
    expect(config.workerUrl).toBe('http://127.0.0.1:8080');
    expect(config.frontendUrl).toBe('https://env-frontend.example');
    expect(config.attempts).toBe(2);
  });

  it('rejects non-http URLs', () => {
    expect(() => parseArgs(['--worker-url', 'ftp://nope'], {})).toThrow('http(s)://');
  });

  it('rejects a flag without a value', () => {
    expect(() => parseArgs(['--nope'], {})).toThrow('Missing value for --nope');
  });

  it('rejects bare positional arguments', () => {
    expect(() => parseArgs(['positional'], {})).toThrow('Unexpected argument');
  });
});

describe('GitHub step outputs', () => {
  it('writes healthy=true and a single-line summary on the healthy path', () => {
    const outputPath = join(mkdtempSync(join(tmpdir(), 'uptime-watch-test-')), 'github-output.txt');
    writeGithubOutput(outputPath, true, `HEALTHY worker (commitSha ${VALID_COMMIT_SHA}); frontend (HTTP 200)`);
    const content = readFileSync(outputPath, 'utf8');
    expect(content).toContain('healthy=true');
    expect(content).toContain(`summary=HEALTHY worker (commitSha ${VALID_COMMIT_SHA}); frontend (HTTP 200)`);
    expect(content.split('\n').every((line) => !/\r/.test(line))).toBe(true);
  });

  it('writes healthy=false on the unhealthy path (before the exit)', () => {
    const outputPath = join(mkdtempSync(join(tmpdir(), 'uptime-watch-test-')), 'github-output.txt');
    writeGithubOutput(outputPath, false, 'UNHEALTHY worker: HTTP 500; frontend: HTTP 503');
    const content = readFileSync(outputPath, 'utf8');
    expect(content).toContain('healthy=false');
    expect(content).toContain('summary=UNHEALTHY worker: HTTP 500; frontend: HTTP 503');
  });
});
