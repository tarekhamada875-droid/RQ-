import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { createTestD1, type TestD1 } from '../../server/db/testD1';
import { insertGarage } from '../../server/db/repos/garages';
import {
  api,
  d1State,
  envWithD1,
  testGarageId,
  armD1,
  startDeletion,
  stepDeletion,
  completeDeletion,
  countRows,
  seedDeletionGarage,
} from './cloudflareWorkerGarageRoutes.testUtils';

describe('CF8 — Garage deletion routes', () => {
  beforeEach(async () => {
    // Batch 11: the auth middleware is D1-only, so D1 is armed for every test;
    // the create/update routes then take their D1 doors.
    d1State.db = createTestD1();
    await insertGarage(d1State.db, {
      id: testGarageId, name: 'Existing Hardening Garage', hourlyRate: 10,
      overnightRate: 50, status: 'approved', dailyCapacity: 40
    });
  });

  afterEach(() => {
    d1State.db = null;
  });

  it('3. POST /api/garages/delete starts a resumable job; bounded steps remove only owned data and complete it', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId, 401);

    const deleteRes = await startDeletion(testGarageId);
    expect(deleteRes.status).toBe(202);
    const body = await deleteRes.json() as any;
    expect(body).toMatchObject({ success: true, garageId: testGarageId, status: 'running', phase: 'preparing', processedRecords: 0 });
    expect(body.jobToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(await countRows(db, 'SELECT id FROM subscribers WHERE garageId = ?', testGarageId)).toBe(402);
    const jobRow = (await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any;
    expect(jobRow.executionMode).toBe('client_steps');

    const firstStepResponse = await stepDeletion(testGarageId, body.jobToken);
    expect(firstStepResponse.status).toBe(200);
    expect(await firstStepResponse.json()).toMatchObject({
      success: true, status: 'running', phase: 'deleting', processedRecords: 200, deletedThisStep: 200
    });
    const completed = await completeDeletion(testGarageId, body.jobToken);
    expect(completed).toMatchObject({ success: true, status: 'completed', phase: 'complete' });

    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', testGarageId)).toBe(0);
    expect(await countRows(db, 'SELECT id FROM subscribers WHERE garageId = ?', testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT sessionId FROM sessions WHERE role = 'garage' AND entityId = ?", testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT id FROM private_pins WHERE id = 'garage-pin'")).toBe(0);
    expect(await countRows(db, 'SELECT id FROM pin_reservations WHERE entityId = ?', testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT id FROM private_pins WHERE id = 'unrelated-pin'")).toBe(1);
    expect(await countRows(db, 'SELECT id FROM retired_pins WHERE id = ?', `hash-${testGarageId}`)).toBe(1);
    expect(((await db.prepare('SELECT status FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any).status).toBe('completed');
    expect(await countRows(db, "SELECT id FROM activity_logs WHERE garageId = ? AND actionType = 'garage_delete'", testGarageId)).toBe(1);
  });

  it('does not let unrelated financial requests consume the garage-deletion limit', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId);
    const now = Date.now();
    await db.prepare('INSERT INTO rate_limits (id, count, resetAt, expiresAt) VALUES (?, ?, ?, ?)')
      .bind('fin:admin-uid', 30, now + 60_000, now + 60_000).run();

    const response = await startDeletion(testGarageId);

    expect(response.status).toBe(202);
    const financialRow = (await db.prepare('SELECT * FROM rate_limits WHERE id = ?').bind('fin:admin-uid').first()) as any;
    expect(Number(financialRow.count)).toBe(30);
    const deletionRow = (await db.prepare('SELECT * FROM rate_limits WHERE id = ?')
      .bind(createHash('sha256').update('garage-delete:admin-uid').digest('hex')).first()) as any;
    expect(Number(deletionRow.count)).toBe(1);
  });

  it('limits new deletion starts and makes a throttled response write no garage or job data', async () => {
    const db = armD1();
    const ids = ['delete-limit-a', 'delete-limit-b', 'delete-limit-c', 'delete-limit-d'];
    for (const id of ids) {
      await insertGarage(db, { id, name: id });
    }

    for (const id of ids.slice(0, 3)) {
      expect((await startDeletion(id)).status).toBe(202);
    }
    const blocked = await startDeletion(ids[3]);
    const body = await blocked.json() as any;
    const rateLimitId = createHash('sha256').update('garage-delete:admin-uid').digest('hex');

    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('Retry-After')).toMatch(/^\d+$/);
    expect(body).toMatchObject({ success: false, code: 'RATE_LIMIT_EXCEEDED', statusCode: 429 });
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(await countRows(db, 'SELECT id FROM garage_deletion_jobs WHERE id = ?', ids[3])).toBe(0);
    const fourthGarage = (await db.prepare('SELECT isDeleting FROM garages WHERE id = ?').bind(ids[3]).first()) as any;
    expect(Number(fourthGarage.isDeleting || 0)).toBe(0);
    const rateRow = (await db.prepare('SELECT count FROM rate_limits WHERE id = ?').bind(rateLimitId).first()) as any;
    expect(Number(rateRow.count)).toBe(3);
  });

  it('returns a running job and reports actual deletion counts through the Admin-only status route', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId, 3);

    const start = await startDeletion(testGarageId);
    expect(start.status).toBe(202);
    const startBody = await start.json() as any;
    expect(startBody).toMatchObject({ success: true, garageId: testGarageId, status: 'running', processedRecords: 0 });
    expect(((await db.prepare('SELECT status FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any).status).toBe('running');

    const firstStep = await stepDeletion(testGarageId, startBody.jobToken);
    expect(await firstStep.json()).toMatchObject({ status: 'running', phase: 'deleting', processedRecords: 4 });
    const status = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ success: true, garageId: testGarageId, status: 'running', phase: 'deleting', processedRecords: 4 });

    await completeDeletion(testGarageId, startBody.jobToken);
    const completedStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());
    expect(await completedStatus.json()).toMatchObject({
      success: true, garageId: testGarageId, status: 'completed', phase: 'complete', processedRecords: 8, retryable: false
    });

    const deniedStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=${testGarageId}`, {
      headers: { Authorization: 'Bearer valid-garage-token-garage-a' }
    }), envWithD1());
    expect(deniedStatus.status).toBe(403);
    const deniedStep = await stepDeletion(testGarageId, startBody.jobToken, 'valid-garage-token-garage-a');
    expect(deniedStep.status).toBe(403);
  });

  it('resumes a client-step job with its token and does not overlap a still-active legacy background job', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId);

    const firstStart = await startDeletion(testGarageId);
    const firstBody = await firstStart.json() as any;
    const resumedStart = await startDeletion(testGarageId);
    const resumedBody = await resumedStart.json() as any;
    expect(firstStart.status).toBe(202);
    expect(resumedStart.status).toBe(202);
    expect(resumedBody.jobToken).toBe(firstBody.jobToken);
    await completeDeletion(testGarageId, resumedBody.jobToken);

    const legacyGarageId = 'legacy-active-delete-test';
    await insertGarage(db, { id: legacyGarageId, name: 'Legacy active garage' });
    await db.prepare(
      `INSERT INTO garage_deletion_jobs (id, garageId, garageName, status, phase, leaseToken, leaseExpiresAt, processedRecords)
       VALUES (?, ?, ?, 'running', 'deleting', '11111111-1111-4111-8111-111111111111', ?, 0)`
    ).bind(legacyGarageId, legacyGarageId, 'Legacy active garage', Date.now() + 60_000).run();
    const legacyStart = await startDeletion(legacyGarageId);
    expect(legacyStart.status).toBe(409);
    expect(await legacyStart.json()).toMatchObject({ code: 'GARAGE_DELETION_STILL_RUNNING', statusCode: 409 });
    expect(((await db.prepare('SELECT leaseToken FROM garage_deletion_jobs WHERE id = ?').bind(legacyGarageId).first()) as any).leaseToken)
      .toBe('11111111-1111-4111-8111-111111111111');
  });

  it('returns machine-readable codes for missing deletion targets and denied status reads', async () => {
    const db = armD1();

    const missingStart = await api.fetch(new Request('http://localhost/api/garages/delete', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer valid-admin-token' },
      body: JSON.stringify({ garageId: 'missing-garage' })
    }), envWithD1());
    expect(missingStart.status).toBe(404);
    expect(await missingStart.json()).toMatchObject({ success: false, code: 'GARAGE_NOT_FOUND', statusCode: 404 });

    const invalidGarageId = await stepDeletion('invalid garage id', 'not-a-job-token');
    expect(invalidGarageId.status).toBe(400);
    expect(await countRows(db, 'SELECT id FROM garage_deletion_jobs')).toBe(0);
    const invalidJobToken = await stepDeletion(testGarageId, 'not-a-job-token');
    expect(invalidJobToken.status).toBe(400);
    expect(await invalidJobToken.json()).toMatchObject({ code: 'INVALID_DELETION_JOB_TOKEN', statusCode: 400 });
    expect(await countRows(db, 'SELECT id FROM garage_deletion_jobs WHERE id = ?', testGarageId)).toBe(0);

    const missingStatus = await api.fetch(new Request(`http://localhost/api/garages/delete-status?garageId=missing-garage`, {
      headers: { Authorization: 'Bearer valid-admin-token' }
    }), envWithD1());
    expect(missingStatus.status).toBe(404);
    expect(await missingStatus.json()).toMatchObject({ success: false, code: 'DELETION_JOB_NOT_FOUND', statusCode: 404 });

    const deniedStatus = await api.fetch(new Request('http://localhost/api/garages/delete-status?garageId=any-garage', {
      headers: { Authorization: 'Bearer valid-garage-token-garage-a' }
    }), envWithD1());
    expect(deniedStatus.status).toBe(403);
    expect(await deniedStatus.json()).toMatchObject({ success: false, code: 'FORBIDDEN', statusCode: 403 });
  });

  it('records a safe failure after a partial batch and resumes without deleting unrelated records', async () => {
    const db = armD1();
    await seedDeletionGarage(db, testGarageId, 401);
    await insertGarage(db, { id: 'other-garage', name: 'Must remain' });

    const start = await startDeletion(testGarageId);
    const startBody = await start.json() as any;
    expect(start.status).toBe(202);
    const firstStep = await stepDeletion(testGarageId, startBody.jobToken);
    expect(await firstStep.json()).toMatchObject({ status: 'running', processedRecords: 200 });

    let failNextJobPrepare = true;
    d1State.db = {
      prepare: (sql: string) => {
        if (failNextJobPrepare && sql.includes('FROM garage_deletion_jobs')) {
          failNextJobPrepare = false;
          throw new Error('D1_QUERY_FAILED:503');
        }
        return db.prepare(sql);
      }
    } as unknown as TestD1;

    const failed = await stepDeletion(testGarageId, startBody.jobToken);
    expect(failed.status).toBe(500);
    expect(await failed.json()).toMatchObject({ code: 'GARAGE_DELETION_FAILED', statusCode: 500 });
    d1State.db = db;
    const failedJob = (await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any;
    expect(failedJob).toMatchObject({
      status: 'failed', phase: 'failed', errorCode: 'GARAGE_DELETION_FAILED', processedRecords: 200
    });
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', testGarageId)).toBe(1);
    expect(await countRows(db, "SELECT id FROM subscribers WHERE garageId = ? AND id = 'subscriber-bulk-0'", testGarageId)).toBe(0);
    expect(await countRows(db, "SELECT id FROM subscribers WHERE garageId = ? AND id = 'subscriber-bulk-400'", testGarageId)).toBe(1);
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', 'other-garage')).toBe(1);

    const retried = await startDeletion(testGarageId);
    expect(retried.status).toBe(202);
    const retryBody = await retried.json() as any;
    expect(retryBody.processedRecords).toBe(200);
    const completed = await completeDeletion(testGarageId, retryBody.jobToken);
    expect(completed).toMatchObject({ success: true, status: 'completed', processedRecords: 406 });
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', testGarageId)).toBe(0);
    expect(await countRows(db, 'SELECT id FROM garages WHERE id = ?', 'other-garage')).toBe(1);
    expect(await countRows(db, "SELECT id FROM activity_logs WHERE garageId = ? AND actionType = 'garage_delete'", testGarageId)).toBe(1);
  });

  it('4. POST /api/garages/delete resumes a running job after the garage root was removed', async () => {
    const db = armD1();
    await db.prepare(
      `INSERT INTO garage_deletion_jobs (id, garageId, garageName, status, phase)
       VALUES (?, ?, 'Synthetic Resume Garage', 'running', 'preparing')`
    ).bind(testGarageId, testGarageId).run();
    await db.prepare('INSERT INTO events (garageId, id) VALUES (?, ?)').bind(testGarageId, 'leftover-event').run();

    const deleteRes = await startDeletion(testGarageId);
    expect(deleteRes.status).toBe(202);
    const startBody = await deleteRes.json() as any;
    expect(startBody).toMatchObject({ success: true, status: 'running' });
    await completeDeletion(testGarageId, startBody.jobToken);
    expect(await countRows(db, 'SELECT id FROM events WHERE garageId = ?', testGarageId)).toBe(0);
    expect(((await db.prepare('SELECT status FROM garage_deletion_jobs WHERE id = ?').bind(testGarageId).first()) as any).status).toBe('completed');
  });
});
