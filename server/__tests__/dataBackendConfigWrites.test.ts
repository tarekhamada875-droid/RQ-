/**
 * Phase 3 PR 7 — dual-backend parity for the system-config write route.
 *
 * The same scenario is seeded against Firestore (MockFirestore) and D1
 * (TestD1), then the same requests run through the same app instance with
 * only DATA_BACKEND/DB differing. The response JSON must be identical —
 * the existing route tests encode the owner's contract; these tests pin
 * the D1 port to the same bytes.
 */
import { vi, describe, it, expect, beforeEach } from 'vitest';
import { MockFirestore, mockAdminAuth, installDefaultWorkerTestSessionHeaders } from '../workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { upsertSystemConfigFields } from '../db/repos/systemConfig';

const mockDb = new MockFirestore();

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

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };

const authedFetch = (method: string, path: string, body?: unknown) => api.fetch(new Request(`http://localhost${path}`, {
  method,
  headers: {
    Authorization: 'Bearer valid-admin-token',
    ...(body !== undefined ? { 'content-type': 'application/json' } : {})
  },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {})
}), workerEnv);

const SEED_CONFIG = { adminColor: '#123456', paymentWalletNumber: '0123456789', creditRate: 1.5 };

function seedFirestoreConfig() {
  mockDb.seed('system_config/global', { ...SEED_CONFIG });
}

async function seedD1Config(db: NonNullable<D1BackendTestState['db']>) {
  await upsertSystemConfigFields(db, { ...SEED_CONFIG });
}

describe('Phase 3 PR 7 — dual-backend config write parity', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('persists an update and serves it back identically on both backends', async () => {
    seedFirestoreConfig();
    const fsPost = await (await authedFetch('POST', '/api/admin/update-system-config', { creditRate: 2, adminColor: '#00FF00' })).json();
    expect(fsPost).toEqual({ success: true, cacheSync: 'not_configured' });
    const fsGet = await (await authedFetch('GET', '/api/system-config')).json();
    expect(fsGet).toEqual({
      success: true,
      config: { adminColor: '#00FF00', paymentWalletNumber: '0123456789', creditRate: 2 }
    });

    const db = createTestD1();
    await seedD1Config(db);
    d1State.db = db;
    const d1Post = await (await authedFetch('POST', '/api/admin/update-system-config', { creditRate: 2, adminColor: '#00FF00' })).json();
    expect(d1Post).toEqual(fsPost);
    const d1Get = await (await authedFetch('GET', '/api/system-config')).json();
    expect(d1Get).toEqual(fsGet);
  });

  it('rejects retired and out-of-range fields identically on both backends', async () => {
    seedFirestoreConfig();
    const fsRetired = await (await authedFetch('POST', '/api/admin/update-system-config', { subscriptionPrices: { a: 1 } })).json();
    expect(fsRetired.success).toBe(false);
    const fsRange = await (await authedFetch('POST', '/api/admin/update-system-config', { creditRate: 0 })).json();
    expect(fsRange.success).toBe(false);

    const db = createTestD1();
    await seedD1Config(db);
    d1State.db = db;
    const d1Retired = await (await authedFetch('POST', '/api/admin/update-system-config', { subscriptionPrices: { a: 1 } })).json();
    expect(d1Retired).toEqual(fsRetired);
    const d1Range = await (await authedFetch('POST', '/api/admin/update-system-config', { creditRate: 0 })).json();
    expect(d1Range).toEqual(fsRange);
  });

  it('serves the default config when nothing was ever written on both backends', async () => {
    const fsGet = await (await authedFetch('GET', '/api/system-config')).json();
    expect(fsGet).toEqual({
      success: true,
      config: { adminColor: '#FF7000', paymentWalletNumber: '', creditRate: 1 }
    });

    const db = createTestD1();
    d1State.db = db;
    const d1Get = await (await authedFetch('GET', '/api/system-config')).json();
    expect(d1Get).toEqual(fsGet);
  });
});
