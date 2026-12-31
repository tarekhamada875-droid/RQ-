import { expect } from 'vitest';
import { type D1BackendTestState, installWorkerTestSessionHeaders } from '../../server/workerTestD1';
import { createTestD1, type TestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import { api } from '../../server/api';

export const d1State: D1BackendTestState = { db: null };
installWorkerTestSessionHeaders(api as any, d1State);

  const operatorToken = 'test-operator-token-32-chars-long!!';
  const baseEnv = { BACKEND_OPERATOR_TOKEN: operatorToken };
  // Deletion routes read env.DB directly; the garage list/detail routes
  // read D1 too — D1 is the only backend.
  export const envWithD1 = () => ({ ...baseEnv, DB: d1State.db });
  export const testGarageId = 'worker-test-garage-cf8';

  export const armD1 = (): TestD1 => {
    const db = createTestD1();
    d1State.db = db;
    return db;
  };

  export const startDeletion = (garageId: string) => api.fetch(new Request('http://localhost/api/garages/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
    body: JSON.stringify({ garageId })
  }), envWithD1());

  export const stepDeletion = (garageId: string, jobToken: string, token = 'valid-admin-token') => api.fetch(new Request('http://localhost/api/garages/delete-step', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ garageId, jobToken })
  }), envWithD1());

  export const completeDeletion = async (garageId: string, jobToken: string) => {
    for (let index = 0; index < 100; index += 1) {
      const response = await stepDeletion(garageId, jobToken);
      const body = await response.json() as any;
      expect(response.status).toBe(200);
      if (body.status === 'completed') return body;
      expect(body.status).toBe('running');
    }
    throw new Error('Synthetic garage deletion did not complete within 100 bounded steps');
  };

  export const countRows = async (db: TestD1, sql: string, ...bind: unknown[]) =>
    ((await db.prepare(sql).bind(...bind).all()).results || []).length;

  export async function seedDeletionGarage(db: TestD1, garageId: string, subscriberCount = 0) {
    await insertGarage(db, { id: garageId, name: 'Existing Hardening Garage' });
    for (let index = 0; index < subscriberCount; index += 1) {
      await db.prepare('INSERT INTO subscribers (garageId, id, plateNumber) VALUES (?, ?, ?)')
        .bind(garageId, `subscriber-bulk-${index}`, `TEST${index}`).run();
    }
    await db.prepare('INSERT INTO subscribers (garageId, id, plateNumber) VALUES (?, ?, ?)')
      .bind(garageId, 'subscriber-1', 'TEST-SUBSCRIBER').run();
    await db.prepare('INSERT INTO activity_logs (id, garageId, actionType, timestamp) VALUES (?, ?, ?, ?)')
      .bind('old-garage-log', garageId, 'old', 1700000000000).run();
    const now = Date.now();
    await db.prepare(
      'INSERT INTO sessions (role, uid, sessionId, entityId, isActive, lastActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    ).bind('garage', `garage-uid-${garageId}`, 'garage-session', garageId, 1, now, now, now).run();
    await db.prepare('INSERT INTO private_pins (id, pinLookupHash, entityType, entityId) VALUES (?, ?, ?, ?)')
      .bind('garage-pin', `hash-${garageId}`, 'garages', garageId).run();
    await db.prepare('INSERT INTO private_pins (id, pinLookupHash, entityType, entityId) VALUES (?, ?, ?, ?)')
      .bind('unrelated-pin', `hash-other-${garageId}`, 'delegates', garageId).run();
    await db.prepare('INSERT INTO pin_reservations (id, lookupHash, entityType, entityId) VALUES (?, ?, ?, ?)')
      .bind('garage-pin-reservation', `hash-res-${garageId}`, 'garages', garageId).run();
  }

export { api };
