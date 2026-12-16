/**
 * Notebook storage health tests: the persistent-storage request, the wipe
 * detector (flag in localStorage survives an IndexedDB wipe), and the
 * useNotebookHealth hook feeding the subscription card from the SAME copy
 * the engine enforces.
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import { createMemoryNotebookStorage } from '../offline/memoryStorage';
import { setNotebookForTests } from '../offline/notebookInstance';
import {
  detectNotebookWipe,
  hasNotebookEverBootstrapped,
  markNotebookBootstrapped,
  requestPersistentStorage
} from '../offline/storageHealth';
import { useNotebookHealth } from './useNotebookHealth';
import type { NotebookGarageProfile } from '../offline/types';

function seedProfile(overrides: Partial<NotebookGarageProfile> = {}): NotebookGarageProfile {
  return {
    exists: true,
    isDeleting: false,
    isLocked: false,
    isSuspended: false,
    hourlyRate: 20,
    overnightRate: 100,
    todayCount: 0,
    lastTransactionDate: null,
    todayRevenue: 0,
    totalRevenue: 0,
    totalVehiclesOut: 0,
    packageEndsAt: Date.now() + 10 * 24 * 60 * 60 * 1000,
    subscribersSyncedAt: null,
    ...overrides
  };
}

describe('storageHealth', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('marks bootstrapped and reads the flag back', () => {
    expect(hasNotebookEverBootstrapped()).toBe(false);
    markNotebookBootstrapped();
    expect(hasNotebookEverBootstrapped()).toBe(true);
  });

  it('detects a wipe: flag set but the notebook profile is gone', async () => {
    markNotebookBootstrapped();
    setNotebookForTests(createMemoryNotebookStorage());
    expect(await detectNotebookWipe()).toBe(true);
  });

  it('reports no wipe when there is no flag (consistent fresh start)', async () => {
    setNotebookForTests(createMemoryNotebookStorage());
    expect(await detectNotebookWipe()).toBe(false);
  });

  it('reports no wipe when the profile exists', async () => {
    markNotebookBootstrapped();
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(seedProfile());
    setNotebookForTests(storage);
    expect(await detectNotebookWipe()).toBe(false);
  });

  it('requestPersistentStorage returns the browser verdict', async () => {
    const persist = vi.fn().mockResolvedValue(true);
    Object.defineProperty(navigator, 'storage', { value: { persist }, configurable: true });
    expect(await requestPersistentStorage()).toBe(true);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it('requestPersistentStorage returns false when the browser refuses', async () => {
    Object.defineProperty(navigator, 'storage', { value: { persist: vi.fn().mockResolvedValue(false) }, configurable: true });
    expect(await requestPersistentStorage()).toBe(false);
  });

  it('requestPersistentStorage returns null when the API is unavailable', async () => {
    Object.defineProperty(navigator, 'storage', { value: undefined, configurable: true });
    expect(await requestPersistentStorage()).toBeNull();
  });
});

describe('useNotebookHealth', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'storage', { value: undefined, configurable: true });
  });

  it('exposes the notebook expiry and marks bootstrapped when the profile exists', async () => {
    const storage = createMemoryNotebookStorage();
    const profile = seedProfile({ packageEndsAt: 1_234_567_890 });
    await storage.putGarageProfile(profile);
    setNotebookForTests(storage);

    const { result } = renderHook(() => useNotebookHealth('g1'));

    await waitFor(() => expect(result.current.hasNotebookProfile).toBe(true));
    expect(result.current.notebookPackageEndsAt).toBe(1_234_567_890);
    expect(result.current.wiped).toBe(false);
    expect(hasNotebookEverBootstrapped()).toBe(true);
  });

  it('flags a wipe when the flag is set but the profile is gone', async () => {
    markNotebookBootstrapped();
    setNotebookForTests(createMemoryNotebookStorage());

    const { result } = renderHook(() => useNotebookHealth('g1'));

    await waitFor(() => expect(result.current.wiped).toBe(true));
    expect(result.current.hasNotebookProfile).toBe(false);
  });

  it('exposes a refused persistence request', async () => {
    Object.defineProperty(navigator, 'storage', { value: { persist: vi.fn().mockResolvedValue(false) }, configurable: true });
    const storage = createMemoryNotebookStorage();
    await storage.putGarageProfile(seedProfile());
    setNotebookForTests(storage);

    const { result } = renderHook(() => useNotebookHealth('g1'));

    await waitFor(() => expect(result.current.persistenceGranted).toBe(false));
  });

  it('stays idle when the notebook flag is off (non-garage or killed switch)', async () => {
    const { setLocalFirstEnabled } = await import('../offline/flag');
    setLocalFirstEnabled(false);
    setNotebookForTests(createMemoryNotebookStorage());

    const { result } = renderHook(() => useNotebookHealth('g1'));

    expect(result.current.hasNotebookProfile).toBe(false);
    expect(result.current.wiped).toBe(false);
    expect(result.current.persistenceGranted).toBeNull();
  });
});
