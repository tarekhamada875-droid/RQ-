import { describe, expect, it } from 'vitest';
import { createTestD1, TestD1 } from './testD1';

/**
 * CONTRACT TEST — the D1 test double must behave like real D1 where the
 * repos depend on it. The behavior pins come from the Phase 2 D1 spike
 * (2026-12-06, verified against real D1 semantics via wrangler's local
 * engine):
 *   1. prepare/bind/first/run/all round-trip bound parameters.
 *   2. first() returns null for a missing row (never throws).
 *   3. batch() is ATOMIC — a failing statement rolls back every earlier
 *      statement in the same batch. This is the money-invariant guarantee
 *      that replaces Firestore transactions.
 *   4. Bind rules: boolean/undefined/Date/object binds THROW (real D1 only
 *      accepts number | string | null | blobs) so conversion bugs surface
 *      in tests, not in production.
 *   5. Migrations apply cleanly on a fresh double and are idempotent-safe
 *      per test (fresh instance per test, never shared).
 */
describe('D1 test double contract (Phase 2 PR 4)', () => {
  it('applies the migrations and round-trips bound reads and writes', async () => {
    const db = createTestD1();
    await db.prepare(
      'INSERT INTO garages (id, name, packageEndsAt, carsInside, updatedAt) VALUES (?, ?, ?, ?, ?)'
    ).bind('g1', 'جراج التجربة', 12, 3, 1765000000000).run();

    const row = await db.prepare('SELECT id, name, packageEndsAt, carsInside FROM garages WHERE id = ?').bind('g1').first();
    expect(row).toEqual({ id: 'g1', name: 'جراج التجربة', packageEndsAt: 12, carsInside: 3 });

    const missing = await db.prepare('SELECT id FROM garages WHERE id = ?').bind('nope').first();
    expect(missing).toBeNull();

    const listed = await db.prepare('SELECT id FROM garages').all();
    expect(listed.results).toHaveLength(1);
    expect(listed.success).toBe(true);
  });

  it('exposes meta.changes on run() like real D1', async () => {
    const db = createTestD1();
    await db.prepare('INSERT INTO garages (id, name) VALUES (?, ?)').bind('g1', 'A').run();
    const updated = await db.prepare('UPDATE garages SET carsInside = 5 WHERE id = ?').bind('g1').run();
    expect(updated.success).toBe(true);
    expect(updated.meta.changes).toBe(1);
  });

  it('returns the requested single column from first(column)', async () => {
    const db = createTestD1();
    await db.prepare('INSERT INTO garages (id, name, packageEndsAt) VALUES (?, ?, ?)').bind('g1', 'A', 7).run();
    const packageEndsAt = await db.prepare('SELECT packageEndsAt FROM garages WHERE id = ?').bind('g1').first('packageEndsAt');
    expect(packageEndsAt).toBe(7);
    await expect(
      db.prepare('SELECT packageEndsAt FROM garages WHERE id = ?').bind('g1').first('no_such_column')
    ).rejects.toThrow('D1_FIRST_COLUMN_NOT_FOUND');
  });

  it('runs batch() atomically — a failing statement rolls back the earlier ones', async () => {
    const db = createTestD1();
    await db.prepare('INSERT INTO garages (id, name, packageEndsAt) VALUES (?, ?, ?)').bind('g1', 'A', 5).run();

    await expect(db.batch([
      db.prepare('UPDATE garages SET packageEndsAt = packageEndsAt + 100 WHERE id = ?').bind('g1'),
      db.prepare('INSERT INTO garages (id, name) VALUES (?, ?)').bind('g1', 'duplicate primary key')
    ])).rejects.toThrow();

    const after = await db.prepare('SELECT packageEndsAt FROM garages WHERE id = ?').bind('g1').first();
    expect(after?.packageEndsAt).toBe(5);
  });

  it('commits a fully-valid batch and returns one result per statement', async () => {
    const db = createTestD1();
    const results = await db.batch([
      db.prepare('INSERT INTO garages (id, name, packageEndsAt) VALUES (?, ?, ?)').bind('g1', 'A', 1),
      db.prepare('INSERT INTO garages (id, name, packageEndsAt) VALUES (?, ?, ?)').bind('g2', 'B', 2)
    ]);
    expect(results).toHaveLength(2);
    expect(results.every((result) => result.success)).toBe(true);
    const count = await db.prepare('SELECT COUNT(*) AS n FROM garages').first('n');
    expect(count).toBe(2);
  });

  it('throws on non-D1 bind types instead of silently coercing', async () => {
    const db = createTestD1();
    expect(() =>
      db.prepare('INSERT INTO garages (id, name, isTrial) VALUES (?, ?, ?)').bind('g1', 'A', true)
    ).toThrow('boolean');
    expect(() =>
      db.prepare('INSERT INTO garages (id, name, createdAt) VALUES (?, ?, ?)').bind('g1', 'A', new Date())
    ).toThrow('Date');
    expect(() =>
      db.prepare('INSERT INTO garages (id, name, extraJson) VALUES (?, ?, ?)').bind('g1', 'A', undefined)
    ).toThrow('undefined');
    expect(() =>
      db.prepare('INSERT INTO garages (id, name, extraJson) VALUES (?, ?, ?)').bind('g1', 'A', { nested: true })
    ).toThrow('object');
    await expect(db.prepare('SELECT COUNT(*) AS n FROM garages').first('n')).resolves.toBe(0);
  });

  it('exec() is line-oriented like real D1', async () => {
    const db = createTestD1();
    const outcome = await db.exec("INSERT INTO garages (id, name) VALUES ('g9', 'exec-row')");
    expect(outcome.count).toBe(1);
    const row = await db.prepare('SELECT name FROM garages WHERE id = ?').bind('g9').first();
    expect(row?.name).toBe('exec-row');
  });

  it('creates an isolated double per call — no cross-test bleed', async () => {
    const a = createTestD1();
    const b: TestD1 = createTestD1();
    await a.prepare('INSERT INTO garages (id, name) VALUES (?, ?)').bind('only-in-a', 'A').run();
    const count = await b.prepare('SELECT COUNT(*) AS n FROM garages').first('n');
    expect(count).toBe(0);
  });
});
