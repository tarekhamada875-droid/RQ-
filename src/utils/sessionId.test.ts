import { beforeEach, describe, expect, it } from 'vitest';
import { getCanonicalSessionId } from './sessionId';
import {
  CANONICAL_SESSION_ID_STORAGE_KEY,
  LEGACY_APP_SESSION_ID_STORAGE_KEY,
  LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY,
} from './storageKeys';

beforeEach(() => {
  localStorage.clear();
});

describe('getCanonicalSessionId', () => {
  it('preserves a valid canonical session id', () => {
    localStorage.setItem(CANONICAL_SESSION_ID_STORAGE_KEY, 'canonical-device-123');

    expect(getCanonicalSessionId()).toBe('canonical-device-123');
  });

  it('uses a valid legacy id when the canonical value is missing or malformed', () => {
    localStorage.setItem(LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY, 'legacy-device-123');
    expect(getCanonicalSessionId()).toBe('legacy-device-123');

    localStorage.setItem(CANONICAL_SESSION_ID_STORAGE_KEY, 'bad session id!');
    expect(getCanonicalSessionId()).toBe('legacy-device-123');
  });

  it('preserves the legacy app session id when newer keys are unavailable', () => {
    localStorage.setItem(LEGACY_APP_SESSION_ID_STORAGE_KEY, 'legacy-app-123');

    expect(getCanonicalSessionId()).toBe('legacy-app-123');
    expect(localStorage.getItem(CANONICAL_SESSION_ID_STORAGE_KEY)).toBe('legacy-app-123');
  });

  it('replaces malformed stored ids with a valid new session id', () => {
    localStorage.setItem(CANONICAL_SESSION_ID_STORAGE_KEY, 'bad session id!');
    localStorage.setItem(LEGACY_GARAGE_DEVICE_ID_STORAGE_KEY, 'also.bad');

    const sessionId = getCanonicalSessionId();

    expect(sessionId).toMatch(/^[A-Za-z0-9_-]{8,128}$/);
    expect(sessionId).not.toBe('bad session id!');
    expect(localStorage.getItem(CANONICAL_SESSION_ID_STORAGE_KEY)).toBe(sessionId);
  });
});
