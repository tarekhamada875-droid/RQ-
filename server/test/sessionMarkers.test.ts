import { describe, expect, it } from 'vitest';
import { activeSessionIds, hashSessionId, removeActiveSession, toSessionSummary } from '../auth/sessionMarkers';

describe('multi-device session markers', () => {
  it('merges the legacy marker with active device sessions without duplicates', () => {
    // C2: the entity markers are legacy residue — nothing writes them anymore.
    // The reader still normalizes them (legacy currentSessionId + stored array)
    // until the retirement sweep deletes the stored fields.
    expect(activeSessionIds({ currentSessionId: 'legacy', activeSessionIds: ['phone', 'legacy', 'phone'] })).toEqual(['phone', 'legacy']);
  });

  it('revokes only the requested device and preserves other sessions', () => {
    const data = { currentSessionId: 'tablet', activeSessionIds: ['phone', 'tablet'] };
    expect(removeActiveSession(data, 'phone')).toEqual(['tablet']);
    expect(removeActiveSession({ activeSessionIds: ['tablet'] }, 'phone')).toEqual(['tablet']);
  });

  it('bounds the active-session marker read to prevent unbounded account-document growth', () => {
    // The read-side cap is 500: legacy stored arrays can never blow up a
    // response even if an old writer left a long list behind.
    const ids = activeSessionIds({ activeSessionIds: Array.from({ length: 501 }, (_, index) => `session-${index}`) });
    expect(ids).toHaveLength(500);
    expect(ids.at(-1)).toBe('session-500');
    expect(ids).not.toContain('session-0');
  });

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
});
