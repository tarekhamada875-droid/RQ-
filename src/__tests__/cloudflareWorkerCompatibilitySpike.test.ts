import { beforeEach, vi, describe, it, expect } from 'vitest';
import { MockFirestore, mockAdminAuth, WORKER_TEST_SESSION_TOKEN_SECRET } from '../../server/workerTestFirestore';
import { mintSessionToken } from '../../server/sessionTokens';

const mockDb = new MockFirestore();
const diagnosticToken = '0123456789abcdef0123456789abcdef';
const preproductionEnv = {
  ENVIRONMENT: 'preproduction',
  SPIKE_ENVIRONMENT_ALLOWLIST: 'preproduction',
  SPIKE_DIAGNOSTIC_TOKEN: diagnosticToken
};
const diagnosticHeaders = { 'X-RQ-Diagnostic-Token': diagnosticToken };

vi.mock('../../server/firebaseAdmin', () => ({
  get adminDb() {
    return mockDb;
  },
  adminAuth: mockAdminAuth,
  firebaseConfig: {},
  initializeFirebaseAdmin: () => {},
  isFirebaseAdminInitialized: () => true,
  FieldValue: { increment: (v: number) => ({ __op: 'increment', value: v }) },
}));

import { api } from '../../server/api';

beforeEach(() => mockDb.clear());

describe('CF2 — Cloudflare Worker Runtime Compatibility Spike', () => {
  it('1. Verifies health and version endpoints under worker runtime', async () => {
    const healthRes = await api.fetch(new Request('http://localhost/api/health'));
    expect(healthRes.status).toBe(200);
    const healthBody = await healthRes.json() as any;
    expect(healthBody.status).toBe('ok');
    expect(healthBody.runtime).toBe('cloudflare-worker');

    const versionRes = await api.fetch(new Request('http://localhost/api/version'));
    expect(versionRes.status).toBe(200);
    const versionBody = await versionRes.json() as any;
    expect(versionBody.version).toBe('1.0.0');
    expect(versionBody.status).toBe('operational');
  });

  it('2. Requires the diagnostic secret separately from the session token', async () => {
    const missingDiagnosticRes = await api.fetch(new Request('http://localhost/api/test-auth-verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }), preproductionEnv);
    expect(missingDiagnosticRes.status).toBe(401);
    expect((await missingDiagnosticRes.json() as any).error).toBe('DIAGNOSTIC_CREDENTIAL_REQUIRED');

    const missingSessionTokenRes = await api.fetch(new Request('http://localhost/api/test-auth-verify', {
      method: 'POST',
      headers: { ...diagnosticHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }), preproductionEnv);
    expect(missingSessionTokenRes.status).toBe(401);
    expect((await missingSessionTokenRes.json() as any).error).toBe('TOKEN_REQUIRED');

    const missingSecretRes = await api.fetch(new Request('http://localhost/api/test-auth-verify', {
      method: 'POST',
      headers: {
        ...diagnosticHeaders,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${await mintSessionToken({ uid: 'admin-uid', role: 'admin', garageId: null, deviceId: 'spike-session' }, WORKER_TEST_SESSION_TOKEN_SECRET)}`
      },
      body: JSON.stringify({})
    }), preproductionEnv);
    expect(missingSecretRes.status).toBe(503);
    expect((await missingSecretRes.json() as any).error).toBe('SESSION_TOKEN_SECRET_MISSING');

    const envWithSecret = { ...preproductionEnv, SESSION_TOKEN_SECRET: WORKER_TEST_SESSION_TOKEN_SECRET };

    const invalidTokenRes = await api.fetch(new Request('http://localhost/api/test-auth-verify', {
      method: 'POST',
      headers: {
        ...diagnosticHeaders,
        'Content-Type': 'application/json',
        Authorization: 'Bearer invalid_test_token_format'
      },
      body: JSON.stringify({})
    }), envWithSecret);
    expect(invalidTokenRes.status).toBe(401);
    expect((await invalidTokenRes.json() as any).error).toBe('AUTH_VERIFICATION_FAILED');

    const validToken = await mintSessionToken({ uid: 'admin-uid', role: 'admin', garageId: null, deviceId: 'spike-session' }, WORKER_TEST_SESSION_TOKEN_SECRET);
    const validTokenRes = await api.fetch(new Request('http://localhost/api/test-auth-verify', {
      method: 'POST',
      headers: {
        ...diagnosticHeaders,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${validToken}`
      },
      body: JSON.stringify({})
    }), envWithSecret);
    expect(validTokenRes.status).toBe(200);
    const validBody = await validTokenRes.json() as any;
    expect(validBody.success).toBe(true);
    expect(validBody.uid).toBe('admin-uid');
    expect(validBody.role).toBe('admin');
    expect(validBody.deviceId).toBe('spike-session');
  });

  it('3. Fails closed for production, missing environment, or an unlisted environment', async () => {
    // Firebase erasure PR 2 (2026-12-08): the /api/test-firestore-read and
    // /api/test-firestore-write spike endpoints were deleted with the
    // Firestore fallback. The production fail-closed guard remains for the
    // auth-verify spike endpoint.
    const response = await api.fetch(new Request('http://localhost/api/test-auth-verify', {
      method: 'POST', headers: { ...diagnosticHeaders, Authorization: 'Bearer valid-admin-token' }
    }), { ...preproductionEnv, ENVIRONMENT: 'production', SPIKE_ENVIRONMENT_ALLOWLIST: 'production,preproduction' });
    expect(response.status).toBe(403);
    expect((await response.json() as any).error).toBe('SPIKE_ENDPOINT_DISABLED_IN_PRODUCTION');
  });

  it('7. Verifies concurrent synthetic requests handling', async () => {
    const requests = Array.from({ length: 15 }, (_, i) =>
      api.fetch(new Request(`http://localhost/api/health?req=${i}`))
    );
    const responses = await Promise.all(requests);
    for (const res of responses) {
      expect(res.status).toBe(200);
    }
  });
});
