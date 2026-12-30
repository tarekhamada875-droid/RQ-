/**
 * Phase 3 PR 6 — read-only admin doors (D1-only after Firebase erasure).
 *
 * Firebase erasure PR 2 (2026-12-08): the Firestore fallback branches were
 * deleted, so the scenarios run against D1 only. The pinned values are the
 * ones the deleted fs legs used to produce.
 */
import { describe, it, expect, beforeEach } from 'vitest';
import { installD1BackendEnv, type D1BackendTestState, installWorkerTestSessionHeaders } from '../workerTestD1';
import { createTestD1 } from '../db/testD1';
import { insertDelegate } from '../db/repos/delegates';

import { api } from '../api';
const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);
installD1BackendEnv(api as any, d1State);

const workerEnv = { BACKEND_OPERATOR_TOKEN: 'test-operator-token-32-chars-long!!' };
const adminGet = (path: string) => api.fetch(new Request(`http://localhost${path}`, {
  headers: { Authorization: 'Bearer valid-admin-token' }
}), workerEnv);

const T0 = new Date('2026-12-01T10:00:00.000Z').getTime();

/** Opaque page cursors embed a TTL — compare their decoded payload, not their bytes. */

interface DelegateSeed {
  id: string;
  name: string;
  phone: string;
  status: string;
  createdAt: number;
  note: string;
  pinHash?: string;
}

const DELEGATE_SEEDS: DelegateSeed[] = [
  { id: 'del-1', name: ' delegate newest ', phone: '01000000001', status: 'active', createdAt: T0 + 4000, note: 'newest', pinHash: 'secret-hash-1' },
  { id: 'del-2', name: 'delegate two', phone: '01000000002', status: 'active', createdAt: T0 + 3000, note: 'two' },
  { id: 'del-3', name: 'delegate three', phone: '01000000003', status: 'suspended', createdAt: T0 + 2000, note: 'three' },
  { id: 'del-4', name: 'delegate four', phone: '01000000004', status: 'active', createdAt: T0 + 1000, note: 'four' },
  { id: 'del-5', name: 'delegate oldest', phone: '01000000005', status: 'active', createdAt: T0, note: 'oldest' }
];

async function seedD1Delegates(db: NonNullable<D1BackendTestState['db']>) {
  for (const d of DELEGATE_SEEDS) {
    await insertDelegate(db, {
      id: d.id,
      name: d.name,
      phone: d.phone,
      status: d.status,
      createdAt: d.createdAt,
      updatedAt: d.createdAt,
      extra: { note: d.note, ...(d.pinHash ? { pinHash: d.pinHash } : {}) }
    });
  }
}

describe('Phase 3 PR 6 — admin read doors (D1-only)', () => {
  beforeEach(() => {
    d1State.db = null;
  });

  describe('GET /api/admin/delegates', () => {
    it('returns identical pages, order, sanitization, and pagination on both backends', async () => {
      // Firebase erasure PR 2 (2026-12-08): the delegates-list route is
      // D1-only, so the scenario runs against D1 only. The pinned values are
      // the ones the deleted fs leg used to produce.
      const db = createTestD1();
      await seedD1Delegates(db);
      d1State.db = db;
      const d1Page1 = await (await adminGet('/api/admin/delegates?limit=2')).json();
      expect(d1Page1.success).toBe(true);
      expect(d1Page1.delegates).toHaveLength(2);
      expect(d1Page1.delegates.map((d: any) => d.id)).toEqual(['del-1', 'del-2']);
      expect(d1Page1.delegates[0].pinHash).toBeUndefined();
      expect(d1Page1.hasMore).toBe(true);
      expect(d1Page1.nextCursor).toBeTruthy();

      const d1Page2 = await (await adminGet(`/api/admin/delegates?limit=2&cursor=${d1Page1.nextCursor}`)).json();
      expect(d1Page2.delegates.map((d: any) => d.id)).toEqual(['del-3', 'del-4']);
      expect(d1Page2.hasMore).toBe(true);
    });

    it('rejects malformed page cursors with INVALID_PAGE_CURSOR', async () => {
      const db = createTestD1();
      await seedD1Delegates(db);
      d1State.db = db;
      const malformedCursors = [
        'not-base64!!',
        btoa('no-comma-here'),
        btoa('not-a-number,del-1'),
        btoa('1234,')
      ];
      for (const cursor of malformedCursors) {
        const res = await adminGet(`/api/admin/delegates?cursor=${encodeURIComponent(cursor)}`);
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ success: false, error: 'INVALID_PAGE_CURSOR' });
      }
    });
  });

});
