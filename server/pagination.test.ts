import { describe, expect, it } from 'vitest';
import { encodePageCursor, parsePageRequest } from './pagination';

describe('Worker Firestore page tokens', () => {
  it('uses the default limit and clamps oversized limits to the maximum', () => {
    expect(parsePageRequest(undefined, undefined, 'route').pageSize).toBe(50);
    expect(parsePageRequest('1000', undefined, 'route').pageSize).toBe(100);
    expect(() => parsePageRequest('0', undefined, 'route')).toThrow('INVALID_PAGE_SIZE');
    expect(() => parsePageRequest('10.5', undefined, 'route')).toThrow('INVALID_PAGE_SIZE');
  });

  it('round-trips a timestamp cursor bound to its route scope', () => {
    const now = 1_800_000_000_000;
    const token = encodePageCursor('admin-garages:admin-1', new Date('2026-10-17T06:00:00.000Z'), 'garage-7', now);
    const page = parsePageRequest('2', token, 'admin-garages:admin-1', now + 1);
    expect(page.pageSize).toBe(2);
    expect(page.cursor).toEqual({ orderValue: new Date('2026-10-17T06:00:00.000Z'), documentId: 'garage-7' });
    expect(() => parsePageRequest(undefined, token, 'admin-garages:admin-2', now + 1)).toThrow('INVALID_PAGE_CURSOR');
    expect(() => parsePageRequest(undefined, token, 'admin-garages:admin-1', now + 30 * 60 * 1000 + 1)).toThrow('INVALID_PAGE_CURSOR');
  });

  it('rejects malformed and oversized cursors', () => {
    expect(() => parsePageRequest(undefined, 'not-a-token', 'route')).toThrow('INVALID_PAGE_CURSOR');
    expect(() => parsePageRequest(undefined, 'a'.repeat(5000), 'route')).toThrow('INVALID_PAGE_CURSOR');
  });
});
