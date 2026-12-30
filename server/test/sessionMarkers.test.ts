import { describe, expect, it } from 'vitest';
import { hashSessionId, toSessionSummary } from '../auth/sessionMarkers';

describe('session summary exposure', () => {
  it('exposes only a one-way session identifier and safe timestamps', () => {
    const summary = toSessionSummary('session-secret', {
      isActive: true,
      createdAt: new Date('2026-09-22T10:00:00.000Z'),
      lastActive: new Date('2026-09-22T10:05:00.000Z'),
      uid: 'uid-secret',
      displayName: 'Private User'
    }, 'session-secret');

    expect(summary).toEqual({
      id: hashSessionId('session-secret'),
      isCurrent: true,
      isActive: true,
      createdAt: '2026-09-22T10:00:00.000Z',
      lastActive: '2026-09-22T10:05:00.000Z'
    });
    expect(JSON.stringify(summary)).not.toContain('session-secret');
    expect(JSON.stringify(summary)).not.toContain('uid-secret');
  });

  it('serializes timestamp-like values and strings without leaking raw values', () => {
    const summary = toSessionSummary('another-session', {
      isActive: false,
      createdAt: { toDate: () => new Date('2026-10-01T08:00:00.000Z') },
      lastActive: '2026-10-01T09:30:00.000Z'
    }, 'caller-session');

    expect(summary.id).toBe(hashSessionId('another-session'));
    expect(summary.isCurrent).toBe(false);
    expect(summary.isActive).toBe(false);
    expect(summary.createdAt).toBe('2026-10-01T08:00:00.000Z');
    expect(summary.lastActive).toBe('2026-10-01T09:30:00.000Z');
  });

  it('treats missing timestamps as null rather than epoch guesses', () => {
    const summary = toSessionSummary('session-x', { isActive: true }, 'session-x');
    expect(summary.createdAt).toBeNull();
    expect(summary.lastActive).toBeNull();
  });
});
