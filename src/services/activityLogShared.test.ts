import { describe, expect, it } from 'vitest';
import {
  isMissingActivityLogIndexError,
  makeActivityLogUnavailableError,
} from './activityLogShared';

/**
 * Audit F-9 (Phase 3, 2026-11-26) contract tests.
 *
 * PR E (wiring audit): the F-6 cap-parity block was retired with the
 * today-transactions feed itself — the check-out route no longer writes
 * check_out activity logs and the reports fallback reads the day's
 * daily_stats doc, so TODAY_ACTIVITY_LOG_LIMIT has no reader and the
 * truncation-warning contract is gone. What must NOT drift is the F-9
 * missing-index classifier and the unavailable-error factory used by the
 * remaining activity_logs consumers (admin credit-grant view, daily report
 * modal); these tests pin that contract.
 */

describe('activityLogShared — F-9 missing-index classifier', () => {
  it('recognizes the failed-precondition + index-message form', () => {
    const err = Object.assign(new Error('The query requires an index. The required index is missing.'), {
      code: 'failed-precondition'
    });
    expect(isMissingActivityLogIndexError(err)).toBe(true);
  });

  it('recognizes the message-only "missing composite index" form', () => {
    // adminActivityService tests trigger the fallback with this exact message.
    expect(isMissingActivityLogIndexError(new Error('missing composite index'))).toBe(true);
    expect(isMissingActivityLogIndexError(new Error('The query requires an index.'))).toBe(true);
  });

  it('rejects failed-precondition errors that are NOT about indexes', () => {
    const err = Object.assign(new Error('some other precondition'), { code: 'failed-precondition' });
    expect(isMissingActivityLogIndexError(err)).toBe(false);
  });

  it('rejects permission-denied errors (the F-9 silent-degradation fix)', () => {
    // Before F-9, adminActivityService fell back on ANY error, including
    // permission-denied, silently masking real authorization problems.
    const err = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied'
    });
    expect(isMissingActivityLogIndexError(err)).toBe(false);
  });

  it('rejects network errors and falsy inputs', () => {
    expect(isMissingActivityLogIndexError(new Error('network request failed'))).toBe(false);
    expect(isMissingActivityLogIndexError(null)).toBe(false);
    expect(isMissingActivityLogIndexError(undefined)).toBe(false);
    expect(isMissingActivityLogIndexError('string')).toBe(false);
  });
});

describe('activityLogShared — F-9 unavailable error factory', () => {
  it('produces a stable code the caller can branch on', () => {
    const cause = new Error('underlying');
    const err = makeActivityLogUnavailableError(cause);
    expect(err.code).toBe('ACTIVITY_LOGS_UNAVAILABLE');
    expect(err.message).toBe('ACTIVITY_LOGS_UNAVAILABLE');
    expect(err.cause).toBe(cause);
  });
});
