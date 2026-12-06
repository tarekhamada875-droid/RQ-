import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';

// Phase 3 (owner connected-audit plan): the server-search hook must debounce
// the header field, return null results below the 2-char minimum (local filter
// fallback), expose the server result set above it, and fail LOUD on errors
// (searchError + results stay null → amber retry strip, never a silent
// pretend-the-local-filter-is-complete answer). A retry token re-runs the
// last query.

vi.mock('../services', () => ({
  garageService: {
    searchAdminGarages: vi.fn(),
  },
}));

import { garageService } from '../services';
import { useAdminGarageSearch } from './useAdminGarageSearch';

const searchMock = vi.mocked(garageService.searchAdminGarages);

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('useAdminGarageSearch', () => {
  it('keeps results null for short queries and never calls the server', async () => {
    const { result, rerender } = renderHook(({ q }) => useAdminGarageSearch(q), { initialProps: { q: 'ج' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    rerender({ q: '' });
    await act(async () => { await vi.advanceTimersByTimeAsync(400); });
    expect(result.current.results).toBeNull();
    expect(result.current.isActive).toBe(false);
    expect(searchMock).not.toHaveBeenCalled();
  });

  it('debounces and returns the server result set with pending garages filtered out', async () => {
    searchMock.mockResolvedValue([
      { id: 'g-1', name: 'جراح العبئة 11', status: 'approved' } as any,
      { id: 'g-p', name: 'معلق', status: 'pending' } as any,
    ]);
    const { result, rerender } = renderHook(({ q }) => useAdminGarageSearch(q), { initialProps: { q: '' } });
    rerender({ q: 'جراح' });
    // Not yet: debounce window.
    expect(searchMock).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(searchMock).toHaveBeenCalledWith('جراح');
    expect(result.current.results).toEqual([{ id: 'g-1', name: 'جراح العبئة 11', status: 'approved' }]);
    expect(result.current.isActive).toBe(true);
  });

  it('fails loud on server errors: results stay null and searchError flips on', async () => {
    searchMock.mockRejectedValueOnce(new Error('worker down'));
    const { result, rerender } = renderHook(({ q }) => useAdminGarageSearch(q), { initialProps: { q: '' } });
    rerender({ q: 'جراح' });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(result.current.searchError).toBe(true);
    expect(result.current.results).toBeNull();
  });

  it('retry re-runs the last query and clears the error on success', async () => {
    searchMock.mockRejectedValueOnce(new Error('worker down'));
    const { result, rerender } = renderHook(({ q }) => useAdminGarageSearch(q), { initialProps: { q: '' } });
    rerender({ q: 'جراح' });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(result.current.searchError).toBe(true);

    searchMock.mockResolvedValueOnce([{ id: 'g-1', status: 'approved' } as any]);
    await act(async () => { result.current.retry(); });
    rerender({ q: 'جراح' });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(searchMock).toHaveBeenCalledTimes(2);
    expect(result.current.searchError).toBe(false);
    expect(result.current.results).toEqual([{ id: 'g-1', status: 'approved' }]);
  });
});
