/**
 * Chip-box bank (local-first Phase 2) — route-level D1 tests for the cut +
 * settle doors. Every owner rule gets an attack:
 *   - cut takes the ENTIRE wallet and leaves it at 0 (never a partial box)
 *   - one active box per garage, ever (re-cut with an empty wallet returns
 *     the same box; re-cut with money back in the wallet demands settle)
 *   - settle refunds unused chips in the same atomic batch that retires
 *     the box, and a replayed settle is a cached duplicate (no double refund)
 *   - a forged token, an oversized burned list, and a cut with no credits
 *     are all rejected
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { MockFirestore, installDefaultWorkerTestSessionHeaders } from './workerTestFirestore';
import { installD1BackendEnv, type D1BackendTestState } from './workerTestD1';
import { createTestD1 } from './db/testD1';
import { upsertSession, upsertSessionIndex } from './db/repos/sessions';
import { hashSessionId } from './auth/sessionMarkers';
import { verifyChipBoxToken } from './boxSignature';

const mockDb = new MockFirestore();
const d1State: D1BackendTestState = { db: null };

import { api } from './api';
installDefaultWorkerTestSessionHeaders(api as any, mockDb, d1State);
installD1BackendEnv(api as any, d1State);

const garageId = 'chip-bank-garage';
const deviceId = 'test-device-1';
const device = { token: `valid-garage-token-${garageId}`, uid: `garage-uid-${garageId}` };
const sessionId = `test-active-garage-${garageId}`;
const TEST_SECRET = 'chip-bank-test-secret-32-chars-long!!';

async function seedSession(db: NonNullable<D1BackendTestState['db']>): Promise<void> {
  const now = Date.now();
  await upsertSession(db, {
    role: 'garage',
    uid: device.uid,
    sessionId,
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: now,
    createdAt: now,
    updatedAt: now
  });
  await upsertSessionIndex(db, {
    id: hashSessionId(`${device.uid}:${sessionId}`),
    uid: device.uid,
    sessionHash: hashSessionId(sessionId),
    role: 'garage',
    entityCollection: 'garages',
    entityId: garageId,
    garageId,
    isActive: true,
    lastActive: now,
    updatedAt: now
  });
}

async function seedGarage(db: NonNullable<D1BackendTestState['db']>, credits: number): Promise<void> {
  const now = Date.now();
  await db.prepare(
    `INSERT INTO garages (id, name, billingModel, credits, hourlyRate, carsInside, todayCount, todayRevenue, updatedAt)
     VALUES (?, ?, 'prepaid_credits', ?, 10, 0, 0, 0, ?)`
  ).bind(garageId, 'Chip Bank Garage', credits, now).run();
  await seedSession(db);
}

const cut = (idempotencyKey: string) => api.fetch(new Request('http://localhost/api/garages/box/cut', {
  method: 'POST',
  headers: { Authorization: `Bearer ${device.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ deviceId, idempotencyKey })
}), { SESSION_TOKEN_SECRET: TEST_SECRET });

const settle = (body: Record<string, unknown>, idempotencyKey: string) => api.fetch(new Request('http://localhost/api/garages/box/settle', {
  method: 'POST',
  headers: { Authorization: `Bearer ${device.token}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ ...body, idempotencyKey })
}), { SESSION_TOKEN_SECRET: TEST_SECRET });

const credits = async (db: NonNullable<D1BackendTestState['db']>) =>
  Number((await db.prepare('SELECT credits FROM garages WHERE id = ?').bind(garageId).first())?.credits);

const activeBox = async (db: NonNullable<D1BackendTestState['db']>) =>
  (await db.prepare(`SELECT * FROM chip_boxes WHERE garageId = ? AND status = 'active'`).bind(garageId).first());

describe('chip-box bank (cut + settle doors)', () => {
  beforeEach(() => {
    mockDb.clear();
    d1State.db = null;
  });

  it('cut takes the ENTIRE wallet, seals a verifiable box, and a re-cut returns the same box (one active box, ever)', async () => {
    const db = createTestD1();
    await seedGarage(db, 50);
    d1State.db = db;

    const res = await cut('cut-key-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.chips).toBe(50);
    expect(body.data.credits).toBe(0);
    expect(await credits(db)).toBe(0);

    const box = await activeBox(db);
    expect(box).not.toBeNull();
    expect(Number(box?.chipsTotal)).toBe(50);
    const tokenOk = await verifyChipBoxToken(body.data.token, {
      boxId: String(box?.id),
      garageId,
      deviceId,
      chips: 50,
      issuedAt: Number(box?.issuedAt)
    }, TEST_SECRET);
    expect(tokenOk).toBe(true);

    const recut = await cut('cut-key-2');
    expect(recut.status).toBe(200);
    const recutBody = await recut.json();
    expect(recutBody.data.boxId).toBe(String(box?.id));
    expect(recutBody.data.existing).toBe(true);
    expect(await credits(db)).toBe(0);
    expect((await db.prepare('SELECT COUNT(*) AS n FROM chip_boxes WHERE garageId = ?').bind(garageId).first() as any).n).toBe(1);
  });

  it('cut with an empty wallet is rejected, and a cut while money is back in the wallet demands a settle first', async () => {
    const db = createTestD1();
    await seedGarage(db, 0);
    d1State.db = db;

    const empty = await cut('cut-key-3');
    expect(empty.status).toBe(409);
    expect((await empty.json()).error).toBe('NO_CREDITS_TO_CUT');

    await db.prepare('UPDATE garages SET credits = 10 WHERE id = ?').bind(garageId).run();
    const funded = await cut('cut-key-4');
    expect(funded.status).toBe(200);
    await db.prepare('UPDATE garages SET credits = 5 WHERE id = ?').bind(garageId).run();
    const whileActive = await cut('cut-key-5');
    expect(whileActive.status).toBe(409);
    expect((await whileActive.json()).error).toBe('SETTLE_REQUIRED');
  });

  it('settle retires the box and refunds the unused chips; a replayed settle is a cached duplicate (no double refund)', async () => {
    const db = createTestD1();
    await seedGarage(db, 50);
    d1State.db = db;

    const cutRes = await cut('settle-cut-1');
    const cutBody = await cutRes.json();
    const boxId = cutBody.data.boxId as string;
    const token = cutBody.data.token as string;

    const burned = Array.from({ length: 30 }, (_, i) => ({ seq: i + 1, plateRaw: `CAR${i + 1}` }));
    const res = await settle({ boxId, token, burned }, 'settle-key-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.success).toBe(true);
    expect(body.data.settled).toBe(true);
    expect(body.data.chipsBurned).toBe(30);
    expect(await credits(db)).toBe(20);

    const box = await db.prepare('SELECT * FROM chip_boxes WHERE id = ?').bind(boxId).first();
    expect(String(box?.status)).toBe('settled');
    expect(Number(box?.chipsBurned)).toBe(30);
    expect(await activeBox(db)).toBeNull();

    const replay = await settle({ boxId, token, burned }, 'settle-key-2');
    expect(replay.status).toBe(200);
    const replayBody = await replay.json();
    expect(replayBody.data.alreadySettled).toBe(true);
    expect(await credits(db)).toBe(20);
  });

  it('a forged token is rejected and the box stays active', async () => {
    const db = createTestD1();
    await seedGarage(db, 50);
    d1State.db = db;

    const cutRes = await cut('forge-cut-1');
    const cutBody = await cutRes.json();
    const boxId = cutBody.data.boxId as string;

    const forged = `${cutBody.data.token.slice(0, -4)}AAAA`;
    const res = await settle({ boxId, token: forged, burned: [{ seq: 1 }] }, 'forge-settle-1');
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('BOX_SIGNATURE_INVALID');
    expect(await activeBox(db)).not.toBeNull();
    expect(await credits(db)).toBe(0);
  });

  it('an impossible burned list (over the signed total, or with duplicate seqs) is rejected', async () => {
    const db = createTestD1();
    await seedGarage(db, 10);
    d1State.db = db;

    const cutRes = await cut('burn-cut-1');
    const cutBody = await cutRes.json();
    const boxId = cutBody.data.boxId as string;
    const token = cutBody.data.token as string;

    const overTotal = Array.from({ length: 11 }, (_, i) => ({ seq: i + 1 }));
    const res1 = await settle({ boxId, token, burned: overTotal }, 'burn-settle-1');
    expect(res1.status).toBe(400);
    expect((await res1.json()).error).toBe('BURN_LIST_INVALID');

    const res2 = await settle({ boxId, token, burned: [{ seq: 1 }, { seq: 1 }] }, 'burn-settle-2');
    expect(res2.status).toBe(400);
    expect((await res2.json()).error).toBe('BURN_LIST_INVALID');

    const res3 = await settle({ boxId, token, burned: [] }, 'burn-settle-3');
    expect(res3.status).toBe(400);
    expect(await activeBox(db)).not.toBeNull();
    expect(await credits(db)).toBe(0);
  });

  it('an unknown box id is not found', async () => {
    const db = createTestD1();
    await seedGarage(db, 10);
    d1State.db = db;

    const res = await settle(
      { boxId: 'box_does_not_exist', token: 'a.b', burned: [{ seq: 1 }] },
      'unknown-settle-1'
    );
    expect(res.status).toBe(404);
    expect((await res.json()).error).toBe('BOX_NOT_FOUND');
  });
});
