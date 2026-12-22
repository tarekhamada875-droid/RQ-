import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('notebookInstance', () => {
  it('shares initialization and retries after a failed open', async () => {
    const first: any = {};
    const second: any = {};
    const open = vi.fn()
      .mockImplementationOnce(() => first)
      .mockImplementationOnce(() => second);
    vi.stubGlobal('indexedDB', { open });
    const { getNotebook } = await import('./notebookInstance');

    const firstAttempt = getNotebook();
    expect(getNotebook()).toBe(firstAttempt);
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(1));
    first.error = new Error('open failed');
    first.onerror?.();
    await expect(firstAttempt).rejects.toThrow('open failed');

    const secondAttempt = getNotebook();
    await vi.waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    second.result = {} as IDBDatabase;
    second.onsuccess?.();
    await expect(secondAttempt).resolves.toBeDefined();
  });
});
