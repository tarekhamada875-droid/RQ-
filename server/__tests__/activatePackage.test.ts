import { beforeEach, describe, expect, it } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { savePackageCatalogD1, activatePackageDoor } from '../db/writePort/packageWrites';
import { firstRow } from '../db/repos/rows';
import { claimIdempotencyRecord } from '../db/repos/idempotency';

// Admin walk-in sale: charging a package onto a garage must stack days on
// top of what remains, record the sale, and never double-charge on a
// repeated idempotency key.

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await insertGarage(db, { id: 'g1', name: 'Garage One', status: 'active', createdAt: 1, updatedAt: 1 });
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, availableToDelegates: true },
  ]);
});

const ACTOR = { actorUid: 'admin-1', actorRole: 'admin' as const };

async function garageRow(columns: string) {
  const row = await firstRow(db, `SELECT ${columns} FROM garages WHERE id = ?`, 'g1');
  expect(row).toBeTruthy();
  return row!;
}

describe('activatePackageDoor', () => {
  it('activates a package on a garage with no prior package', async () => {
    const outcome = await activatePackageDoor(db, {
      ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'k1',
    });
    expect(outcome.status).toBe('ok');
    const row = await garageRow('packageEndsAt, packageId, packageName');
    expect(row.packageId).toBe('pkg_30');
    expect(row.packageName).toBe('شهر كامل');
    expect(Number(row.packageEndsAt)).toBeGreaterThan(Date.now());
  });

  it('stacks days on top of remaining time instead of replacing it', async () => {
    await activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'k1' });
    const first = await garageRow('packageEndsAt');
    const endsAfterFirst = Number(first.packageEndsAt);

    await activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'k2' });
    const second = await garageRow('packageEndsAt');
    const endsAfterSecond = Number(second.packageEndsAt);

    expect(endsAfterSecond).toBeGreaterThanOrEqual(endsAfterFirst + 30 * 24 * 60 * 60 * 1000 - 1000);
  });

  it('never double-charges on a repeated idempotency key', async () => {
    await activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'same-key' });
    const first = await garageRow('packageEndsAt');
    const endsAfterFirst = Number(first.packageEndsAt);

    const outcome = await activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'same-key' });
    expect(outcome.status).toBe('duplicate');

    const second = await garageRow('packageEndsAt');
    expect(Number(second.packageEndsAt)).toBe(endsAfterFirst);
    const sales = await db.prepare('SELECT COUNT(*) AS n FROM package_sales WHERE garageId = ?').bind('g1').all();
    expect(Number(sales.results?.[0]?.n)).toBe(1);
  });

  it('records the sale row', async () => {
    await activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'pkg_30', idempotencyKey: 'k1' });
    const sales = await db.prepare('SELECT garageId, packageId, days, priceEgp FROM package_sales WHERE garageId = ?').bind('g1').all();
    expect(sales.results?.length).toBe(1);
    expect(sales.results?.[0]?.packageId).toBe('pkg_30');
    expect(Number(sales.results?.[0]?.days)).toBe(30);
    expect(Number(sales.results?.[0]?.priceEgp)).toBe(450);
  });

  it('fails closed when an idempotency claim has no saved result', async () => {
    const idempotencyKey = 'incomplete-key';
    await claimIdempotencyRecord(db, {
      idempotencyKey,
      endpoint: '/api/admin/activate-package',
      actorUid: ACTOR.actorUid
    });

    const outcome = await activatePackageDoor(db, {
      ...ACTOR,
      garageId: 'g1',
      packageId: 'pkg_30',
      idempotencyKey
    });

    expect(outcome).toEqual({ status: 'reuse-error' });
    const sales = await db.prepare('SELECT COUNT(*) AS n FROM package_sales WHERE garageId = ?').bind('g1').all();
    expect(Number(sales.results?.[0]?.n)).toBe(0);
  });

  it('refuses unknown garages and unknown packages', async () => {
    const badGarage = await activatePackageDoor(db, { ...ACTOR, garageId: 'missing', packageId: 'pkg_30', idempotencyKey: 'k1' });
    expect(badGarage).toMatchObject({ status: 'not-found', error: 'GARAGE_NOT_FOUND' });
    const badPackage = await activatePackageDoor(db, { ...ACTOR, garageId: 'g1', packageId: 'missing', idempotencyKey: 'k2' });
    expect(badPackage).toMatchObject({ status: 'not-found', error: 'PACKAGE_NOT_FOUND' });
  });
});
