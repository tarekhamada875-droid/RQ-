/**
 * Admin summary repo — D1 access for the admin_summary table (Phase 3 PR 6).
 * admin_summary is a single 'global' doc in Firestore; keyed by id here.
 */
import { firstRow, type D1Db, type Row } from './rows';
import { ADMIN_SUMMARY_DOC_SPEC, rowToDoc } from '../docShape';

export async function getAdminSummary(db: D1Db, id = 'global'): Promise<(Row & { id: string }) | null> {
  const row = await firstRow(db, 'SELECT * FROM admin_summary WHERE id = ?', id);
  return row ? { id: String(row.id), ...rowToDoc(row, ADMIN_SUMMARY_DOC_SPEC) } : null;
}

/** The income door's one-time alignment: Σ totalAdminRevenue over all garages. */
export async function sumGarageTotalAdminRevenue(db: D1Db): Promise<number> {
  const row = await firstRow(db, 'SELECT COALESCE(SUM(totalAdminRevenue), 0) AS total FROM garages');
  return row ? Number(row.total) : 0;
}

/**
 * Merge-write mirroring `summaryRef.set(payload, { merge: true })`.
 * `extra` merges into extraJson (read-modify-write inside the caller — the
 * single-writer alignment stamp makes the race window harmless).
 */
export async function updateAdminSummary(db: D1Db, id: string, fields: Row): Promise<void> {
  const existing = await firstRow(db, 'SELECT extraJson FROM admin_summary WHERE id = ?', id);
  let extra: Row = {};
  if (existing?.extraJson) {
    try { extra = JSON.parse(String(existing.extraJson)); } catch { extra = {}; }
  }
  const stamped: Row = { ...fields };
  if (stamped.extra !== undefined) {
    extra = { ...extra, ...(stamped.extra as Row) };
    delete stamped.extra;
  }
  const columns = Object.keys(stamped).filter((column) => column !== 'id');
  const params = columns.map((column) => stamped[column] ?? null);
  await db.prepare(
    `INSERT INTO admin_summary (id, extraJson${columns.length ? ', ' + columns.join(', ') : ''})
     VALUES (?, ?${columns.length ? ', ' + columns.map(() => '?').join(', ') : ''})
     ON CONFLICT (id) DO UPDATE SET ${[
      ...columns.map((column) => `${column} = excluded.${column}`),
      'extraJson = excluded.extraJson'
    ].join(', ')}`
  ).bind(id, JSON.stringify(extra), ...params).run();
}

export async function countGarages(db: D1Db): Promise<number> {
  const row = await firstRow(db, 'SELECT COUNT(*) AS n FROM garages');
  return row ? Number(row.n) : 0;
}

/** Test/seed helper: write an explicit summary row (no merge) — replaces any existing row, like mockDb.seed. */
export async function insertAdminSummary(db: D1Db, fields: Row, id = 'global'): Promise<void> {
  const stamped = { ...fields };
  const extra = (stamped.extra as Row | undefined) ?? {};
  delete stamped.extra;
  const columns = Object.keys(stamped);
  await db.prepare(
    `INSERT OR REPLACE INTO admin_summary (id, extraJson${columns.length ? ', ' + columns.join(', ') : ''})
     VALUES (?, ?${columns.length ? ', ' + columns.map(() => '?').join(', ') : ''})`
  ).bind(id, JSON.stringify(extra), ...columns.map((column) => stamped[column] ?? null)).run();
}
