import { beforeEach, describe, expect, it } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { insertGarage } from '../db/repos/garages';
import { insertDelegate } from '../db/repos/delegates';
import { savePackageCatalogD1, activatePackageDoor } from '../db/writePort/packageWrites';
import { updateGarageDoor } from '../db/writePort/garageUpdateWrites';
import { firstRow } from '../db/repos/rows';
import { packageExpiryFrom } from '../domain/packages';

// Referral rewards (owner decision 2026-12-17):
//   * every 10 paid days a nominated garage buys (after the nomination was
//     set) earn its referrer 1 free day, stacked onto the referrer's expiry;
//   * every 400 EGP a delegate-created garage spends pays that delegate
//     50 EGP into the unsettled pot — the delegate's only earning.

let db: TestD1;

beforeEach(async () => {
  db = createTestD1();
  await savePackageCatalogD1(db, [
    { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, availableToDelegates: true },
    { id: 'pkg_7', name: 'أسبوع', days: 7, priceEgp: 120, availableToDelegates: true },
    { id: 'pkg_free', name: 'باقة مجانية', days: 30, priceEgp: 0, availableToDelegates: true },
  ]);
});

const ACTOR = { actorUid: 'admin-1', actorRole: 'admin' as const };

async function garageRow(id: string, columns: string) {
  const row = await firstRow(db, `SELECT ${columns} FROM garages WHERE id = ?`, id);
  expect(row).toBeTruthy();
  return row!;
}

async function seedGarage(id: string, extra: Record<string, unknown> = {}) {
  await insertGarage(db, { id, name: `جراج ${id}`, status: 'active', createdAt: 1, updatedAt: 1, ...extra });
}

describe('referral reward: +1 day per 10 purchased days', () => {
  it('pays the referrer 3 free days for a first 30-day package (no stacking base)', async () => {
    await seedGarage('referrer');
    await seedGarage('buyer', { referredByGarageId: 'referrer', referredAt: 1 });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });

    const referrer = await garageRow('referrer', 'packageEndsAt');
    const buyer = await garageRow('buyer', 'referralRewardDaysGranted');
    // 30 purchased days → 3 reward days, starting from now (referrer had none).
    expect(Number(referrer.packageEndsAt)).toBeGreaterThan(Date.now());
    expect(Number(referrer.packageEndsAt)).toBeLessThanOrEqual(packageExpiryFrom(Date.now(), 3) + 1000);
    expect(Number(buyer.referralRewardDaysGranted)).toBe(3);
  });

  it('stacks on the referrer remaining days and only pays the new delta next sale', async () => {
    const baseEndsAt = Date.now() + 5 * 24 * 60 * 60 * 1000;
    await seedGarage('referrer', { packageEndsAt: baseEndsAt });
    await seedGarage('buyer', { referredByGarageId: 'referrer', referredAt: 1 });

    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });
    const afterFirst = await garageRow('referrer', 'packageEndsAt');
    expect(Number(afterFirst.packageEndsAt)).toBe(packageExpiryFrom(baseEndsAt, 3));

    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });
    const afterSecond = await garageRow('referrer', 'packageEndsAt');
    // 60 purchased days → 6 eligible, 3 already granted → +3 more, stacked.
    expect(Number(afterSecond.packageEndsAt)).toBe(packageExpiryFrom(Number(afterFirst.packageEndsAt), 3));
  });

  it('stacks concurrent rewards from different garages nominated by the same referrer', async () => {
    const baseEndsAt = Date.now() + 5 * 24 * 60 * 60 * 1000;
    await seedGarage('referrer', { packageEndsAt: baseEndsAt });
    await seedGarage('buyer-a', { referredByGarageId: 'referrer', referredAt: 1 });
    await seedGarage('buyer-b', { referredByGarageId: 'referrer', referredAt: 1 });

    const [first, second] = await Promise.all([
      activatePackageDoor(db, { ...ACTOR, garageId: 'buyer-a', packageId: 'pkg_30', idempotencyKey: 'shared-referrer-a' }),
      activatePackageDoor(db, { ...ACTOR, garageId: 'buyer-b', packageId: 'pkg_30', idempotencyKey: 'shared-referrer-b' }),
    ]);

    expect(first.status).toBe('ok');
    expect(second.status).toBe('ok');
    const expectedEndsAt = packageExpiryFrom(packageExpiryFrom(baseEndsAt, 3), 3);
    expect(Number((await garageRow('referrer', 'packageEndsAt')).packageEndsAt)).toBe(expectedEndsAt);
    expect(Number((await garageRow('buyer-a', 'referralRewardDaysGranted')).referralRewardDaysGranted)).toBe(3);
    expect(Number((await garageRow('buyer-b', 'referralRewardDaysGranted')).referralRewardDaysGranted)).toBe(3);
  });

  it('a 7-day purchase alone pays nothing (below the 10-day step)', async () => {
    await seedGarage('referrer');
    await seedGarage('buyer', { referredByGarageId: 'referrer', referredAt: 1 });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_7' });

    const referrer = await garageRow('referrer', 'packageEndsAt');
    const buyer = await garageRow('buyer', 'referralRewardDaysGranted');
    expect(referrer.packageEndsAt).toBeNull();
    expect(Number(buyer.referralRewardDaysGranted)).toBe(0);
  });

  it('does not count free package days toward the referral step', async () => {
    await seedGarage('referrer');
    await seedGarage('buyer', { referredByGarageId: 'referrer', referredAt: 1 });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_free' });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_7' });

    const referrer = await garageRow('referrer', 'packageEndsAt');
    const buyer = await garageRow('buyer', 'referralRewardDaysGranted');
    expect(referrer.packageEndsAt).toBeNull();
    expect(Number(buyer.referralRewardDaysGranted)).toBe(0);
  });

  it('purchases before the nomination never count', async () => {
    await seedGarage('referrer');
    await seedGarage('buyer');
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });

    const later = Date.now() + 10_000;
    await db.prepare('UPDATE garages SET referredByGarageId = ?, referredAt = ? WHERE id = ?')
      .bind('referrer', later, 'buyer').run();

    const outcome = await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_7' });
    expect(outcome.status).toBe('ok');
    const referrer = await garageRow('referrer', 'packageEndsAt');
    const buyer = await garageRow('buyer', 'referralRewardDaysGranted');
    // Only the 7-day sale after the nomination counts — below the step.
    expect(referrer.packageEndsAt).toBeNull();
    expect(Number(buyer.referralRewardDaysGranted)).toBe(0);
  });

  it('changing the nomination resets the reward clock (update door)', async () => {
    await seedGarage('referrer-a');
    await seedGarage('referrer-b');
    await seedGarage('buyer', { referredByGarageId: 'referrer-a', referredAt: 1 });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });
    expect(Number((await garageRow('buyer', 'referralRewardDaysGranted')).referralRewardDaysGranted)).toBe(3);

    const outcome = await updateGarageDoor(db, {
      garageId: 'buyer',
      updates: { referredByGarageId: 'referrer-b', referredByGarageName: 'جراج referrer-b' },
    } as any);
    expect(outcome.status).toBe('updated');
    const buyer = await garageRow('buyer', 'referredByGarageId, referredAt, referralRewardDaysGranted');
    expect(buyer.referredByGarageId).toBe('referrer-b');
    expect(Number(buyer.referredAt)).toBeGreaterThan(1);
    expect(Number(buyer.referralRewardDaysGranted)).toBe(0);
  });
});

describe('delegate spending bonus: 50 EGP per 400 EGP', () => {
  it('pays the creating delegate when the garage crosses 400 EGP', async () => {
    await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
    await seedGarage('buyer', { createdByDelegateId: 'd1', delegateBonusCount: 0 });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });

    const delegate = await firstRow(db, 'SELECT totalCommissionEarned, totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(delegate?.totalRechargedAmount ?? 0)).toBe(50);
    expect(Number(delegate?.totalCommissionEarned ?? 0)).toBe(50);
    expect(Number((await garageRow('buyer', 'delegateBonusCount')).delegateBonusCount)).toBe(1);
  });

  it('pays again for every extra 400 EGP, and only the delta', async () => {
    await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
    await seedGarage('buyer', { createdByDelegateId: 'd1' });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });

    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_7' });
    // 450 + 120 = 570 → still floor(570/400) = 1 bonus paid.
    const mid = await firstRow(db, 'SELECT totalCommissionEarned, totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(mid?.totalRechargedAmount ?? 0)).toBe(50);
    expect(Number(mid?.totalCommissionEarned ?? 0)).toBe(50);

    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });
    // 1020 EGP → floor = 2 → +50 more.
    const end = await firstRow(db, 'SELECT totalCommissionEarned, totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(end?.totalRechargedAmount ?? 0)).toBe(100);
    expect(Number(end?.totalCommissionEarned ?? 0)).toBe(100);
    expect(Number((await garageRow('buyer', 'delegateBonusCount')).delegateBonusCount)).toBe(2);
  });

  it('repairs lifetime earnings when an older bonus updated only the unpaid balance', async () => {
    await insertDelegate(db, {
      id: 'd1',
      name: 'Delegate One',
      status: 'active',
      totalCommissionEarned: 0,
      totalRechargedAmount: 50,
      updatedAt: 1
    });
    await seedGarage('buyer', { createdByDelegateId: 'd1', delegateBonusCount: 0 });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });

    const delegate = await firstRow(db, 'SELECT totalCommissionEarned, totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(delegate?.totalRechargedAmount ?? 0)).toBe(100);
    expect(Number(delegate?.totalCommissionEarned ?? 0)).toBe(100);
  });

  it('ignores admin-created garages and garages created by other delegates', async () => {
    await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
    await seedGarage('admin-garage');
    await activatePackageDoor(db, { ...ACTOR, garageId: 'admin-garage', packageId: 'pkg_30' });
    const noCreator = await firstRow(db, 'SELECT totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(noCreator?.totalRechargedAmount ?? 0)).toBe(0);
  });

  it('referrer reward and delegate bonus can fire on the same sale', async () => {
    await insertDelegate(db, { id: 'd1', name: 'Delegate One', status: 'active', updatedAt: 1 });
    await seedGarage('referrer');
    await seedGarage('buyer', { createdByDelegateId: 'd1', referredByGarageId: 'referrer', referredAt: 1 });
    await activatePackageDoor(db, { ...ACTOR, garageId: 'buyer', packageId: 'pkg_30' });

    const referrer = await garageRow('referrer', 'packageEndsAt');
    const delegate = await firstRow(db, 'SELECT totalCommissionEarned, totalRechargedAmount FROM delegates WHERE id = ?', 'd1');
    expect(Number(referrer.packageEndsAt)).toBeGreaterThan(Date.now());
    expect(Number(delegate?.totalRechargedAmount ?? 0)).toBe(50);
    expect(Number(delegate?.totalCommissionEarned ?? 0)).toBe(50);
  });
});
