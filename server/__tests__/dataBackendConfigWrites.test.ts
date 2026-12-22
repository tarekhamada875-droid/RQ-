/**
 * Phase 3 PR 7 — system-config write route (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 (2026-12-08): the Firestore fallback branch was
 * deleted, so the scenario runs against D1 only. The pinned response
 * bytes below are the ones the deleted fs leg used to produce.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { upsertSystemConfigFields } from '../db/repos/systemConfig';

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);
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

const SEED_CONFIG = { adminColor: '#123456', paymentWalletNumber: '0123456789' };

async function seedD1Config(db: NonNullable<D1BackendTestState['db']>) {
  await upsertSystemConfigFields(db, { ...SEED_CONFIG });
}

describe('Phase 3 PR 7 — config write (D1-only)', () => {
  beforeEach(() => {
    d1State.db = null;
  });

  it('persists an update and serves it back identically on both backends', async () => {
    // Firebase erasure PR 2 (2026-12-08): the Firestore fallback branch was
    // deleted, so the scenario runs against D1 only. The pinned response
    // bytes below are the ones the deleted fs leg used to produce.
    const db = createTestD1();
    await seedD1Config(db);
    d1State.db = db;
    const d1Post = await (await authedFetch('POST', '/api/admin/update-system-config', { adminColor: '#00FF00' })).json();
    expect(d1Post).toEqual({ success: true });
    const d1Get = await (await authedFetch('GET', '/api/system-config')).json();
    expect(d1Get).toEqual({
      success: true,
      config: { adminColor: '#00FF00', paymentWalletNumber: '0123456789', supportPhone: '' }
    });
  });

  it('persists the admin contact phone and serves it back to clients', async () => {
    const db = createTestD1();
    await seedD1Config(db);
    d1State.db = db;
    const post = await (await authedFetch('POST', '/api/admin/update-system-config', { supportPhone: '01012345678' })).json();
    expect(post).toEqual({ success: true });
    const get = await (await authedFetch('GET', '/api/system-config')).json();
    expect(get).toEqual({
      success: true,
      config: { adminColor: '#123456', paymentWalletNumber: '0123456789', supportPhone: '01012345678' }
    });
  });

  it('normalizes and persists both contact numbers together', async () => {
    const db = createTestD1();
    await seedD1Config(db);
    d1State.db = db;
    const post = await (await authedFetch('POST', '/api/admin/update-system-config', {
      paymentWalletNumber: ' ١٢٣٤٥ ',
      supportPhone: ' 01033334444 ',
    })).json();
    expect(post).toEqual({ success: true });
    const get = await (await authedFetch('GET', '/api/system-config')).json();
    expect(get).toEqual({
      success: true,
      config: { adminColor: '#123456', paymentWalletNumber: '12345', supportPhone: '01033334444' }
    });
  });

  it('rejects retired and out-of-range fields with the pinned rejection contract', async () => {
    // Firebase erasure PR 2 (2026-12-08): the Firestore fallback branch was
    // deleted, so the scenario runs against D1 only — and session resolution
    // is D1-only too, so every request needs a live test D1 attached before
    // it fires (the old db-null leg could only pass via a same-second
    // session-cache hit — a latent race that failed CI randomly).
    const db = createTestD1();
    await seedD1Config(db);
    d1State.db = db;
    const retired = await (await authedFetch('POST', '/api/admin/update-system-config', { subscriptionPrices: { a: 1 } })).json();
    expect(retired.success).toBe(false);
    const retiredCreditRate = await (await authedFetch('POST', '/api/admin/update-system-config', { creditRate: 0 })).json();
    expect(retiredCreditRate.success).toBe(false);
    for (const field of ['referralFeePerRenewal', 'delegateMonthlyCommission']) {
      const response = await (await authedFetch('POST', '/api/admin/update-system-config', { [field]: 100 })).json();
      expect(response).toMatchObject({ success: false, error: 'Retired configuration field' });
    }
  });

  it('serves the default config when nothing was ever written', async () => {
    // D1-only after the Firebase erasure: a live test D1 must be attached
    // before the first request so session resolution can resolve (see the
    // rejection test above). No config rows are seeded — the defaults are
    // the contract.
    const db = createTestD1();
    d1State.db = db;
    const getDefault = await (await authedFetch('GET', '/api/system-config')).json();
    expect(getDefault).toEqual({
      success: true,
      config: { adminColor: '#16A34A', paymentWalletNumber: '', supportPhone: '' }
    });
  });
});
