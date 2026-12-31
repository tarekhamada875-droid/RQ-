import { beforeEach, describe, expect, it, vi } from 'vitest';

const serviceMocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  apiCall: vi.fn(),
}));

vi.mock('../api/apiClient', () => ({ apiFetch: serviceMocks.apiFetch }));
vi.mock('../api/apiCall', () => ({ apiCall: serviceMocks.apiCall }));
vi.mock('../services/deviceSession', () => ({
  getDeviceSessionUser: () => null,
  getStoredSessionToken: () => '',
  ensureDeviceSession: vi.fn(async () => {
    throw new Error('no device session in test');
  }),
  setRoleSessionToken: vi.fn(),
  clearDeviceSession: vi.fn(),
  getCanonicalSessionId: () => 'server_session',
}));
vi.mock('../debug/debugRecorder', () => ({
  debugRecorder: { authEvent: vi.fn(), sessionEvent: vi.fn() },
}));

import {
  claimEntitySession,
  listActiveSessions,
  refreshEntitySession,
  releaseEntitySession,
  revokeActiveSession,
} from './authService';

const garageParams = {
  role: 'garage' as const,
  entityId: 'garage-1',
  sessionId: 'session-1',
  uid: 'test-uid-1',
};

beforeEach(() => {
  serviceMocks.apiFetch.mockReset();
  serviceMocks.apiCall.mockReset();
});

describe('session lifecycle — server authority', () => {
  it('refreshes the session through the server without direct database writes from the browser', async () => {
    serviceMocks.apiFetch.mockResolvedValue({ valid: true });

    await expect(refreshEntitySession(garageParams)).resolves.toBe(true);

    expect(serviceMocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(serviceMocks.apiFetch).toHaveBeenCalledWith('/api/auth/validate-or-refresh-session', {
      method: 'POST',
      body: expect.objectContaining({
        uid: 'test-uid-1',
        sessionId: 'session-1',
        role: 'garage',
        entityId: 'garage-1',
      }),
    });
  });

  it('returns false when the server explicitly rejects the refresh', async () => {
    serviceMocks.apiFetch.mockResolvedValue({ valid: false });
    await expect(refreshEntitySession(garageParams)).resolves.toBe(false);
  });

  it('returns null (not a revocation) when the refresh transport fails', async () => {
    serviceMocks.apiFetch.mockRejectedValue(new Error('network down'));
    await expect(refreshEntitySession(garageParams)).resolves.toBeNull();
  });

  it('claim validates against the server first and skips a second claim when already valid', async () => {
    const dispatchEvent = vi.spyOn(window, 'dispatchEvent');
    serviceMocks.apiFetch.mockResolvedValue({ valid: true });

    await expect(claimEntitySession(garageParams)).resolves.toBeUndefined();

    expect(serviceMocks.apiFetch).toHaveBeenCalledTimes(1);
    expect(serviceMocks.apiFetch).toHaveBeenCalledWith('/api/auth/validate-or-refresh-session', expect.anything());
    expect(dispatchEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'rq-session-ready' }));
    dispatchEvent.mockRestore();
  });

  it('fails closed with SESSION_INVALID when the server confirms the session is invalid', async () => {
    serviceMocks.apiFetch.mockResolvedValue({ valid: false });

    await expect(claimEntitySession(garageParams)).rejects.toThrow('SESSION_INVALID');
    expect(serviceMocks.apiFetch).toHaveBeenCalledTimes(1);
  });

  it('fails closed with SESSION_SERVER_UNAVAILABLE and preserves the network code', async () => {
    serviceMocks.apiFetch.mockRejectedValue(Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' }));

    await expect(claimEntitySession(garageParams)).rejects.toMatchObject({
      message: 'SESSION_SERVER_UNAVAILABLE',
      code: 'NETWORK_ERROR',
    });
  });

  it('admin claim falls back to the PIN claim endpoint when validation is unconfirmed', async () => {
    serviceMocks.apiFetch
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ success: true });

    await expect(claimEntitySession({ ...garageParams, role: 'admin', entityId: 'auth_pin', pin: '12345' }))
      .resolves.toBeUndefined();

    expect(serviceMocks.apiFetch).toHaveBeenNthCalledWith(2, '/api/auth/claim-admin-session', expect.objectContaining({
      method: 'POST',
      body: expect.objectContaining({ pin: '12345' }),
    }));
  });

  it('release posts to the server release endpoint', async () => {
    serviceMocks.apiFetch.mockResolvedValue({});

    await expect(releaseEntitySession(garageParams)).resolves.toBeUndefined();

    expect(serviceMocks.apiFetch).toHaveBeenCalledWith('/api/auth/release-session', {
      method: 'POST',
      body: expect.objectContaining({
        uid: 'test-uid-1',
        sessionId: 'session-1',
        role: 'garage',
        entityId: 'garage-1',
      }),
    });
  });
});

describe('admin active sessions', () => {
  const sessionKey = 'a'.repeat(64);

  it('lists active sessions from the API response', async () => {
    const sessions = [{
      id: sessionKey,
      isCurrent: true,
      isActive: true,
      createdAt: '2026-09-23T05:00:00.000Z',
      lastActive: '2026-09-23T05:10:00.000Z'
    }];
    serviceMocks.apiCall.mockResolvedValue({ sessions });

    await expect(listActiveSessions()).resolves.toEqual(sessions);
    expect(serviceMocks.apiCall).toHaveBeenCalledWith('/api/auth/sessions');
  });

  it('returns an empty array when the sessions field is missing or invalid', async () => {
    serviceMocks.apiCall.mockResolvedValue({ sessions: 'not-an-array' });
    await expect(listActiveSessions()).resolves.toEqual([]);
  });

  it('revokes a valid opaque session key with DELETE', async () => {
    serviceMocks.apiCall.mockResolvedValue({ revokedSession: sessionKey, wasCurrent: false });

    await expect(revokeActiveSession(sessionKey)).resolves.toEqual({ revokedSession: sessionKey, wasCurrent: false });
    expect(serviceMocks.apiCall).toHaveBeenCalledWith(`/api/auth/sessions/${sessionKey}`, { method: 'DELETE' });
  });

  it('rejects a malformed session key before any API call', async () => {
    await expect(revokeActiveSession('not-a-hash')).rejects.toThrow('INVALID_SESSION_KEY');
    expect(serviceMocks.apiCall).not.toHaveBeenCalled();
  });
});
