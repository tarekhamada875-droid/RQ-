import { beforeEach, describe, expect, it } from 'vitest';
import { createTestD1, type TestD1 } from '../db/testD1';
import { listPackagesD1, savePackageCatalogD1 } from '../db/writePort/packageWrites';
import { parsePackageCatalog, parsePackageCatalogJson, TRIAL_PACKAGE } from '../domain/packages';

// The admin catalog must survive the save → load round trip exactly, or
// packages the admin creates never reach the garage charge list.

let db: TestD1;

beforeEach(() => {
  db = createTestD1();
});

describe('trial package', () => {
  it('uses the owner-approved two-day free trial', () => {
    expect(TRIAL_PACKAGE).toMatchObject({ id: 'trial_2d', days: 2, priceEgp: 0 });
  });
});

describe('retired package commission fields', () => {
  it.each(['delegateCommissionEgp', 'commissionEgp'])('rejects %s', (field) => {
    expect(() => parsePackageCatalog([{
      id: 'pkg_30',
      name: 'شهر كامل',
      days: 30,
      priceEgp: 450,
      [field]: 100
    }])).toThrowError('INVALID_PACKAGE_COMMISSION');
  });
});

describe('stored package catalog compatibility', () => {
  it.each(['delegateCommissionEgp', 'commissionEgp'])('ignores legacy %s when reading', (field) => {
    expect(parsePackageCatalogJson(JSON.stringify([{
      id: 'pkg_30',
      name: 'شهر كامل',
      days: 30,
      priceEgp: 450,
      [field]: 100
    }]))).toEqual([{
      id: 'pkg_30',
      name: 'شهر كامل',
      days: 30,
      priceEgp: 450
    }]);
  });

  it('ignores the retired delegate availability flag when reading old catalogs', () => {
    // Owner decision 2027-01 removed `availableToDelegates` with the delegate
    // renewal flow. Old stored catalogs may still carry it and must keep
    // loading, but the parser never outputs it again.
    expect(parsePackageCatalogJson(JSON.stringify([{
      id: 'pkg_30',
      name: 'شهر كامل',
      days: 30,
      priceEgp: 450,
      availableToDelegates: true,
    }]))).toEqual([{
      id: 'pkg_30',
      name: 'شهر كامل',
      days: 30,
      priceEgp: 450
    }]);
  });

  it('never emits the retired flag on a fresh save', () => {
    const parsed = parsePackageCatalog([
      { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450, availableToDelegates: false },
    ]);
    expect(parsed).toEqual([{ id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450 }]);
    expect('availableToDelegates' in parsed[0]).toBe(false);
  });
});

describe('package catalog persistence', () => {
  it('returns the saved catalog on reload', async () => {
    const catalog = [
      { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450 },
      { id: 'pkg_7', name: 'أسبوع', days: 7, priceEgp: 120 },
    ];
    await savePackageCatalogD1(db, catalog);
    expect(await listPackagesD1(db)).toEqual(catalog);
  });

  it('replaces the whole catalog on a second save', async () => {
    await savePackageCatalogD1(db, [
      { id: 'pkg_30', name: 'شهر كامل', days: 30, priceEgp: 450 },
    ]);
    await savePackageCatalogD1(db, [
      { id: 'pkg_30', name: 'شهر كامل — معدّل', days: 30, priceEgp: 500 },
      { id: 'pkg_90', name: '٣ شهور', days: 90, priceEgp: 1200 },
    ]);
    const loaded = await listPackagesD1(db);
    expect(loaded.length).toBe(2);
    expect(loaded[0].priceEgp).toBe(500);
    expect(loaded[1].id).toBe('pkg_90');
  });

  it('returns an empty list when nothing was saved', async () => {
    expect(await listPackagesD1(db)).toEqual([]);
  });
});
