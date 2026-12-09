import { vi, beforeEach, describe, it, expect } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../../server/workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../../server/workerTestD1';
import { createTestD1 } from '../../server/db/testD1';
import { upsertSystemConfigFields } from '../../server/db/repos/systemConfig';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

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
installDefaultWorkerTestSessionHeaders(api, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

describe('CF3 — Cloudflare Worker HTTP Foundation', () => {
  beforeEach(() => {
    mockDb.clear();
    // Batch 11: the auth middleware is D1-only — arm D1 so the default
    // session fixtures mirror into the sessions/session_index tables.
    d1State.db = createTestD1();
  });

  it('1. Verifies correlation ID and operation ID injection in all responses', async () => {
    const res = await api.fetch(new Request('http://localhost/api/health', {
      headers: {
        'x-correlation-id': 'custom_corr_12345',
        'x-operation-id': 'custom_op_67890'
      }
    }));

    expect(res.status).toBe(200);
    expect(res.headers.get('x-correlation-id')).toBe('custom_corr_12345');
    expect(res.headers.get('x-operation-id')).toBe('custom_op_67890');
    const body = await res.json() as any;
    expect(body.status).toBe('ok');
    expect(body.runtime).toBe('cloudflare-worker');
  });

  it('2. Automatically generates correlation ID when missing from request', async () => {
    const res = await api.fetch(new Request('http://localhost/api/version'));
    expect(res.status).toBe(200);
    const corrId = res.headers.get('x-correlation-id');
    const opId = res.headers.get('x-operation-id');

    expect(corrId).toBeDefined();
    expect(corrId?.startsWith('corr_')).toBe(true);
    expect(opId).toBeDefined();
    expect(opId?.startsWith('op_')).toBe(true);
  });

  it('3. Rejects anonymous system-config reads before touching Firestore', async () => {
    mockDb.seed('system_config/global', { walletNumber: 'private-wallet', syntheticSensitiveField: 'private' });
    mockDb.resetDocumentCounts();

    const res = await api.fetch(new Request('http://localhost/api/system-config'));
    expect(res.status).toBe(401);
    expect(mockDb.documentReadCount).toBe(0);

    const body = await res.json() as any;
    expect(body.success).toBe(false);
    expect(body.config).toBeUndefined();
  });

  it('4. Returns only the active allowlisted config projection to each signed-in app role', async () => {
    await upsertSystemConfigFields(d1State.db!, { adminColor: '#123456' });

    for (const token of [
      'valid-admin-token',
      'valid-garage-token-g1',
      'valid-delegate-token'
    ]) {
      const res = await api.fetch(new Request('http://localhost/api/system-config', {
        headers: { Authorization: `Bearer ${token}` }
      }));
      expect(res.status).toBe(200);
      const body = await res.json() as any;
      expect(body.success).toBe(true);
      expect(body.config).toEqual({
        adminColor: '#123456',
        paymentWalletNumber: '',
        creditRate: 1
      });
    }
  });

  it('5. Preserves the authenticated default config when the document is missing', async () => {
    const res = await api.fetch(new Request('http://localhost/api/system-config', {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-correlation-id')).toBeDefined();

    const body = await res.json() as any;
    expect(body.success).toBe(true);
    expect(body.config.adminColor).toBe('#FF7000');
    expect(body.config.walletNumber).toBeUndefined();
    expect(body.config.paymentWalletNumber).toBe('');
    expect(body.config.subscriptionPrices).toBeUndefined();
  });

  it('6. Does not allow the read-only backend operator token to access private system config', async () => {
    const operatorToken = 'test-operator-token-32-chars-long!!';
    mockDb.resetDocumentCounts();
    const res = await api.fetch(new Request('http://localhost/api/system-config', {
      headers: { 'x-backend-operator-token': operatorToken }
    }), { BACKEND_OPERATOR_TOKEN: operatorToken });

    expect(res.status).toBe(403);
    expect(mockDb.documentReadCount).toBe(0);
  });

  it('7. Enforces authentication on POST /api/admin/update-system-config', async () => {
    // Missing credentials
    const unauthRes = await api.fetch(new Request('http://localhost/api/admin/update-system-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ walletNumber: '01000000000' })
    }));

    expect(unauthRes.status).toBe(401);
    const unauthBody = await unauthRes.json() as any;
    expect(unauthBody.success).toBe(false);
    expect(unauthBody.error).toContain('UNAUTHORIZED');
  });

  it('8. Rejects operator token on POST /api/admin/update-system-config but allows valid admin token', async () => {
    const operatorToken = 'test-operator-token-32-chars-long!!';
    
    // 1. Should reject operator token on mutations
    const opRes = await api.fetch(new Request('http://localhost/api/admin/update-system-config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-backend-operator-token': operatorToken
      },
      body: JSON.stringify({ })
    }), { BACKEND_OPERATOR_TOKEN: operatorToken });

    expect(opRes.status).toBe(403);
    const opBody = await opRes.json() as any;
    expect(opBody.success).toBe(false);

    // 2. Should allow valid admin token
    // Firebase erasure PR 2 (2026-12-08): update-system-config is D1-only.
    d1State.db = createTestD1();
    const adminRes = await api.fetch(new Request('http://localhost/api/admin/update-system-config', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer valid-admin-token'
      },
      body: JSON.stringify({ })
    }), { BACKEND_OPERATOR_TOKEN: operatorToken });

    expect(adminRes.status).toBe(200);
    const adminBody = await adminRes.json() as any;
    expect(adminBody.success).toBe(true);
  });

  it('9. Verifies CORS policy rejects or handles disallowed origins gracefully', async () => {
    // Allowed origin
    const allowedRes = await api.fetch(new Request('http://localhost/api/health', {
      method: 'OPTIONS',
      headers: {
        'Origin': 'https://rq-acg.pages.dev',
        'Access-Control-Request-Method': 'GET'
      }
    }));
    expect(allowedRes.status).toBe(204);
    expect(allowedRes.headers.get('access-control-allow-origin')).toBe('https://rq-acg.pages.dev');

    // Disallowed external origin
    const disallowedRes = await api.fetch(new Request('http://localhost/api/health', {
      method: 'OPTIONS',
      headers: {
        'Origin': 'https://malicious-website.com',
        'Access-Control-Request-Method': 'GET'
      }
    }));
    expect(disallowedRes.headers.get('access-control-allow-origin')).not.toBe('https://malicious-website.com');
  });
});
