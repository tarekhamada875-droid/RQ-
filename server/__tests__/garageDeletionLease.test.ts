import { describe, expect, it } from 'vitest';
import { createTestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import type { D1Db, D1PreparedStatement } from '../db/repos/rows';
import { processGarageDeletionStepDoor } from '../db/writePort/garageDeletionWrites';

const NOW = 1_800_000_000_000;
const ACTOR = { uid: 'admin-1', role: 'admin', displayName: 'Admin' };

async function seedJob(db: D1Db, leaseExpiresAt: number): Promise<void> {
  await insertGarage(db, { id: 'g1', name: 'Garage One' });
  await db.prepare(
    `INSERT INTO garage_deletion_jobs (
      id, garageId, garageName, status, phase, executionMode,
      cleanupCollectionIndex, processedRecords, leaseToken, leaseExpiresAt, createdAt, updatedAt
    ) VALUES (?, ?, ?, 'running', 'preparing', 'client_steps', 0, 0, ?, ?, ?, ?)`,
  ).bind('g1', 'g1', 'Garage One', 'token-old', leaseExpiresAt, NOW, NOW).run();
}

async function readJob(db: D1Db): Promise<Record<string, unknown> | null> {
  return db.prepare('SELECT * FROM garage_deletion_jobs WHERE id = ?').bind('g1').first();
}

function changeTokenOnJobUpdate(db: D1Db, nextToken: string): D1Db {
  return {
    prepare(sql: string): D1PreparedStatement {
      const wrap = (statement: D1PreparedStatement): D1PreparedStatement => ({
        bind: (...values: unknown[]) => wrap(statement.bind(...values)),
        first: (column?: string) => statement.first(column),
        all: () => statement.all(),
        run: async () => {
          if (sql.startsWith('UPDATE garage_deletion_jobs')) {
            await db.prepare('UPDATE garage_deletion_jobs SET leaseToken = ? WHERE id = ?')
              .bind(nextToken, 'g1').run();
          }
          return statement.run();
        },
      });
      return wrap(db.prepare(sql));
    },
    batch: (statements: D1PreparedStatement[]) => db.batch(statements),
    exec: (sql: string) => db.exec(sql),
  };
}

describe('garage deletion lease guards', () => {
  it('rejects an expired lease before advancing the job', async () => {
    const db = createTestD1();
    await seedJob(db, NOW - 1);

    await expect(
      processGarageDeletionStepDoor(db, 'g1', 'token-old', ACTOR, NOW),
    ).rejects.toThrow('GARAGE_DELETION_IN_PROGRESS');

    expect(await readJob(db)).toMatchObject({ phase: 'preparing', leaseToken: 'token-old' });
  });

  it('rejects a stale token when the job changes before the update', async () => {
    const db = createTestD1();
    await seedJob(db, NOW + 60_000);
    const wrapped = changeTokenOnJobUpdate(db, 'token-new');

    await expect(
      processGarageDeletionStepDoor(wrapped, 'g1', 'token-old', ACTOR, NOW),
    ).rejects.toThrow('GARAGE_DELETION_IN_PROGRESS');

    expect(await readJob(db)).toMatchObject({ phase: 'preparing', leaseToken: 'token-new' });
  });

  it('advances a job with an active lease and current token', async () => {
    const db = createTestD1();
    await seedJob(db, NOW + 60_000);

    const result = await processGarageDeletionStepDoor(db, 'g1', 'token-old', ACTOR, NOW);

    expect(result.phase).toBe('finalizing');
    expect(await readJob(db)).toMatchObject({ phase: 'finalizing', leaseToken: 'token-old' });
  });
});
