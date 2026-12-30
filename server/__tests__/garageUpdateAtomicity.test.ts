import { describe, expect, it } from 'vitest';
import { createTestD1 } from '../db/testD1';
import { getGarageDoc, insertGarage } from '../db/repos/garages';
import { firstRow } from '../db/repos/rows';
import { updateGarageDoor } from '../db/writePort/garageUpdateWrites';

async function seedGarage(db: ReturnType<typeof createTestD1>) {
  await insertGarage(db, {
    id: 'g1',
    name: 'Garage One',
    nameKey: 'garageone',
    phone: '01000000000',
    hourlyRate: 10,
    overnightRate: 20,
    status: 'pending',
    isTrial: false,
    createdAt: 1,
    updatedAt: 1
  });
}

const updateArgs = {
  garageId: 'g1',
  updates: { status: 'approved' },
  isRateChangeRequest: false,
  actorUid: null,
  markSummaryStale: true
};

describe('garage update atomicity', () => {
  it('rolls back garage and trial writes when the summary write fails', async () => {
    const db = createTestD1();
    await seedGarage(db);
    await db.exec(`CREATE TRIGGER fail_admin_summary_insert BEFORE INSERT ON admin_summary BEGIN SELECT RAISE(ABORT, 'forced summary failure'); END;`);

    await expect(updateGarageDoor(db, updateArgs)).rejects.toThrow('forced summary failure');

    const garage = await getGarageDoc(db, 'g1');
    expect(garage).toMatchObject({ status: 'pending', isTrial: false, packageId: null });
    const summary = await firstRow(db, 'SELECT COUNT(*) AS n FROM admin_summary');
    expect(Number(summary?.n ?? 0)).toBe(0);
  });

  it('returns not-found when the garage is deleted before the batch', async () => {
    const db = createTestD1();
    await seedGarage(db);
    const originalBatch = db.batch.bind(db);
    let batchCalls = 0;
    db.batch = async (statements) => {
      batchCalls += 1;
      if (batchCalls === 1) await db.prepare('DELETE FROM garages WHERE id = ?').bind('g1').run();
      return originalBatch(statements);
    };

    const outcome = await updateGarageDoor(db, updateArgs);

    expect(outcome).toEqual({ status: 'not-found' });
    expect(batchCalls).toBe(1);
    const summary = await firstRow(db, 'SELECT COUNT(*) AS n FROM admin_summary');
    expect(Number(summary?.n ?? 0)).toBe(0);
  });

  it('retries a stale version against the latest garage state', async () => {
    const db = createTestD1();
    await seedGarage(db);
    const originalBatch = db.batch.bind(db);
    let batchCalls = 0;
    db.batch = async (statements) => {
      batchCalls += 1;
      if (batchCalls === 1) {
        await db.prepare('UPDATE garages SET phone = ?, updatedAt = ? WHERE id = ?')
          .bind('01999999999', 2, 'g1').run();
      }
      return originalBatch(statements);
    };

    const outcome = await updateGarageDoor(db, { ...updateArgs, markSummaryStale: false });

    expect(outcome).toEqual({ status: 'updated' });
    expect(batchCalls).toBe(2);
    const garage = await getGarageDoc(db, 'g1');
    expect(garage).toMatchObject({ status: 'approved', phone: '01999999999' });
  });
});
