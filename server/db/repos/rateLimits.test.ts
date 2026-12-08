/**
 * Financial rate-limit repo tests — the D1 replacement for the Firestore
 * transaction limiter on every money-path route (2026-12-08 prod incident:
 * the fs limiter read frozen Firestore and returned 503
 * RATE_LIMITER_UNAVAILABLE for all financial routes). These lock the
 * observable fs contract: 30 allowed per fixed 60s window per key, deny
 * until resetAt, fresh window after reset, expiry-only cleanup.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { createTestD1 } from '../testD1';
import type { TestD1 } from '../testD1';
import {
  consumeFinancialRateLimit,
  deleteExpiredRateLimits,
  FINANCIAL_RATE_LIMIT_MAX_REQUESTS,
  FINANCIAL_RATE_LIMIT_WINDOW_MS
} from './rateLimits';

let db: TestD1;

beforeEach(() => {
  db = createTestD1();
});

const NOW = 1_700_000_000_000;

describe('consumeFinancialRateLimit', () => {
  it(`allows the first ${FINANCIAL_RATE_LIMIT_MAX_REQUESTS} requests in a window and denies the next`, async () => {
    for (let i = 0; i < FINANCIAL_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      expect(await consumeFinancialRateLimit(db, 'actor-1', NOW)).toBe(true);
    }
    expect(await consumeFinancialRateLimit(db, 'actor-1', NOW + 1)).toBe(false);
    expect(await consumeFinancialRateLimit(db, 'actor-1', NOW + 2)).toBe(false);
  });

  it('tracks actor keys independently', async () => {
    for (let i = 0; i < FINANCIAL_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      await consumeFinancialRateLimit(db, 'actor-1', NOW);
    }
    expect(await consumeFinancialRateLimit(db, 'actor-1', NOW)).toBe(false);
    expect(await consumeFinancialRateLimit(db, 'actor-2', NOW)).toBe(true);
  });

  it('opens a fresh window after resetAt passes', async () => {
    for (let i = 0; i < FINANCIAL_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      await consumeFinancialRateLimit(db, 'actor-1', NOW);
    }
    expect(await consumeFinancialRateLimit(db, 'actor-1', NOW + FINANCIAL_RATE_LIMIT_WINDOW_MS - 1)).toBe(false);
    expect(await consumeFinancialRateLimit(db, 'actor-1', NOW + FINANCIAL_RATE_LIMIT_WINDOW_MS)).toBe(true);
    expect(await consumeFinancialRateLimit(db, 'actor-1', NOW + FINANCIAL_RATE_LIMIT_WINDOW_MS + 1)).toBe(true);

    const row = (await db.prepare("SELECT count, resetAt, expiresAt FROM rate_limits WHERE id = 'fin:actor-1'").first()) as Record<string, unknown> | null;
if (!row) throw new Error('rate_limits row missing');
    expect(Number(row.count)).toBe(2);
    expect(Number(row.resetAt)).toBe(NOW + 2 * FINANCIAL_RATE_LIMIT_WINDOW_MS);
    expect(Number(row.expiresAt)).toBe(NOW + 2 * FINANCIAL_RATE_LIMIT_WINDOW_MS);
  });

  it('keeps the window open on denial (resetAt is not pushed out by denied requests)', async () => {
    for (let i = 0; i < FINANCIAL_RATE_LIMIT_MAX_REQUESTS; i += 1) {
      await consumeFinancialRateLimit(db, 'actor-1', NOW);
    }
    await consumeFinancialRateLimit(db, 'actor-1', NOW + 1000);
    const row = (await db.prepare("SELECT resetAt FROM rate_limits WHERE id = 'fin:actor-1'").first()) as Record<string, unknown> | null;
if (!row) throw new Error('rate_limits row missing');
    expect(Number(row.resetAt)).toBe(NOW + FINANCIAL_RATE_LIMIT_WINDOW_MS);
  });
});

describe('deleteExpiredRateLimits', () => {
  it('deletes only rows whose expiresAt has passed', async () => {
    await consumeFinancialRateLimit(db, 'old', NOW);
    await consumeFinancialRateLimit(db, 'fresh', NOW + FINANCIAL_RATE_LIMIT_WINDOW_MS - 1);

    const deleted = await deleteExpiredRateLimits(db, NOW + FINANCIAL_RATE_LIMIT_WINDOW_MS);
    expect(deleted).toBeGreaterThanOrEqual(1);
    const remaining = await db.prepare('SELECT id FROM rate_limits').all();
    const ids = (remaining.results || []).map((r) => String(r.id));
    expect(ids).toContain('fin:fresh');
    expect(ids).not.toContain('fin:old');
  });
});
