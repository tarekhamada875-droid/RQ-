import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearDeviceSession, getDeviceSessionUser, getStoredSessionToken } from './deviceSession';
import { DEVICE_SESSION_STORAGE_KEY } from '../utils/storageKeys';

function tokenForRole(role: string): string {
  const payload = Buffer.from(JSON.stringify({
    uid: `${role}-uid`,
    role,
    garageId: role === 'garage' ? 'garage-1' : null,
    deviceId: 'device-1',
    iat: 1,
    exp: 1,
  })).toString('base64url');
  return `${payload}.signature`;
}

function storeSession(role: string, expiresAt: number): string {
  const token = tokenForRole(role);
  localStorage.setItem(DEVICE_SESSION_STORAGE_KEY, JSON.stringify({
    uid: `${role}-uid`,
    token,
    expiresAt,
  }));
  return token;
}

beforeEach(() => {
  clearDeviceSession();
  localStorage.clear();
});

afterEach(() => {
  clearDeviceSession();
  localStorage.clear();
});

describe('device session expiry policy', () => {
  it('keeps an expired garage credential usable for offline work', () => {
    const token = storeSession('garage', Date.now() - 1000);

    expect(getDeviceSessionUser()).toEqual({ uid: 'garage-uid' });
    expect(getStoredSessionToken()).toBe(token);
  });

  it('still rejects an expired admin credential', () => {
    storeSession('admin', Date.now() - 1000);

    expect(getDeviceSessionUser()).toBeNull();
    expect(getStoredSessionToken()).toBe('');
  });
});
