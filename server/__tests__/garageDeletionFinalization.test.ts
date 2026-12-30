import { describe, expect, it } from 'vitest';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import type { D1Db, D1PreparedStatement } from '../db/repos/rows';
import { processGarageDeletionStepDoor } from '../db/writePort/garageDeletionWrites';

const NOW = 1_800_000_000_000;
const ACTOR = { uid: 'admin-1', role: 'admin', displayName: 'Admin' };

async function seedFinalizingJob(db: D1Db): Promise<void> {
  await insertGarage(db, { id: 'g1', name: 'Garage One' });
  await db.prepare('UPDATE garages SET isDeleting = 1 WHERE id = ?').bind('g1').run();
  await db.prepare(
    `INSERT INTO package_sales (id, garageId, packageId, packageName, days, priceEgp, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).bind('sale-1', 'g1', 'pkg-1', 'Package', 30, 450, NOW).run();
  await db.prepare(
    `INSERT INTO package_requests
      (id, delegateId, garageId, packageId, days, priceEgp, status, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)`,
  ).bind('request-1', 'delegate-1', 'g1', 'pkg-1', 30, 450, NOW).run();
  await db.prepare(
    `INSERT INTO garage_deletion_jobs (
      id, garageId, garageName, auditLogId, status, phase, executionMode,
      cleanupCollectionIndex, processedRecords, leaseToken, leaseExpiresAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, ?, 'running', 'finalizing', 'client_steps', 999, 0, ?, ?, ?, ?)`,
  ).bind('g1', 'g1', 'Garage One', 'log-delete', 'token-old', NOW + 60_000, NOW, NOW).run();
}

async function countRows(db: D1Db, sql: string, ...params: unknown[]): Promise<number> {
  const row = await db.prepare(sql).bind(...params).first();
  return Number(row?.n ?? 0);
}

function changeTokenBeforeBatch(db: D1Db, nextToken: string): D1Db {
  return {
    prepare: (sql: string) => db.prepare(sql),
    exec: (sql: string) => db.exec(sql),
    batch: async (statements: D1PreparedStatement[]) => {
      await db.prepare('UPDATE garage_deletion_jobs SET leaseToken = ? WHERE id = ?')
        .bind(nextToken, 'g1').run();
      return db.batch(statements);
    },
  };
}

describe('garage deletion finalization atomicity', () => {
  it('rolls back every finalization write when a later delete fails', async () => {
    const db = createTestD1();
    await seedFinalizingJob(db);
    await db.exec("CREATE TRIGGER fail_garage_delete BEFORE DELETE ON garages BEGIN SELECT RAISE(ABORT, 'forced garage delete failure'); END;");

    await expect(
      processGarageDeletionStepDoor(db, 'g1', 'token-old', ACTOR, NOW),
    ).rejects.toThrow('forced garage delete failure');

    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM package_sales WHERE garageId = ?', 'g1')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM package_requests WHERE garageId = ?', 'g1')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM activity_logs WHERE id = ?', 'log-delete')).toBe(0);
    expect(await db.prepare('SELECT id FROM garages WHERE id = ?').bind('g1').first()).toMatchObject({ id: 'g1' });
    expect(await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind('g1').first()).toMatchObject({
      status: 'running',
      phase: 'finalizing',
      leaseToken: 'token-old',
    });
  });

  it('does not delete data when the claim changes before finalization', async () => {
    const db = createTestD1();
    await seedFinalizingJob(db);
    const wrapped = changeTokenBeforeBatch(db, 'token-new');

    await expect(
      processGarageDeletionStepDoor(wrapped, 'g1', 'token-old', ACTOR, NOW),
    ).rejects.toThrow('GARAGE_DELETION_IN_PROGRESS');

    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM package_sales WHERE garageId = ?', 'g1')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM package_requests WHERE garageId = ?', 'g1')).toBe(1);
    expect(await countRows(db, 'SELECT COUNT(*) AS n FROM activity_logs WHERE id = ?', 'log-delete')).toBe(0);
    expect(await db.prepare('SELECT id FROM garages WHERE id = ?').bind('g1').first()).toMatchObject({ id: 'g1' });
    expect(await db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind('g1').first()).toMatchObject({
      status: 'running',
      phase: 'finalizing',
      leaseToken: 'token-new',
    });
  });
});
