import { describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';

// Phase 3 (owner connected-audit plan): the config-sync failure banner. The
// Worker never fails a save because the cache bump failed — it returns
// cacheSync: 'failed' instead. The hook must surface that as a distinct
// `cacheSyncWarning` (the amber banner) while the save still counts as
// successful, and clear it with the other messages.

import { useSettingSave } from './useSettingSave';

const renderSave = (saver: (value: string) => Promise<void | 'ok' | 'failed' | 'not_configured'>) =>
  renderHook(() => useSettingSave<string>({
    fetcher: async () => 'persisted',
    saver,
  }));

describe('useSettingSave — cacheSyncWarning (Phase 3)', () => {
  it('sets cacheSyncWarning when the saver reports a failed cache bump', async () => {
    const saver = vi.fn().mockResolvedValue('failed');
    const { result } = renderSave(saver as any);
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    let saved = false;
    await act(async () => { saved = await result.current.save('next', 'تم الحفظ', 'فشل'); });

    expect(saved).toBe(true);
    expect(result.current.saveSuccess).toBe('تم الحفظ');
    expect(result.current.cacheSyncWarning).toBe(true);
  });

  it('stays clean when the cache bump succeeds or is not configured', async () => {
    const saver = vi.fn().mockResolvedValue('not_configured');
    const { result } = renderSave(saver as any);
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => { await result.current.save('next', 'تم الحفظ', 'فشل'); });
    expect(result.current.cacheSyncWarning).toBe(false);
  });

  it('clearMessages clears the warning together with the other messages', async () => {
    const saver = vi.fn().mockResolvedValue('failed');
    const { result } = renderSave(saver as any);
    await waitFor(() => expect(result.current.isLoading).toBe(false));

    await act(async () => { await result.current.save('next', 'تم الحفظ', 'فشل'); });
    expect(result.current.cacheSyncWarning).toBe(true);

    act(() => { result.current.clearMessages(); });
    expect(result.current.cacheSyncWarning).toBe(false);
    expect(result.current.saveSuccess).toBe('');
  });
});
