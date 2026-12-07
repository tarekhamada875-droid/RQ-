/**
 * System config repo — D1 access for the system_config table (Phase 3 PR 7).
 * Single 'global' row mirroring the Firestore system_config/global doc.
 */
import { firstRow, type D1Db, type Row } from './rows';

export async function getSystemConfigRow(db: D1Db, id = 'global'): Promise<Row | null> {
  return firstRow(db, 'SELECT * FROM system_config WHERE id = ?', id);
}

/**
 * Merge-write mirroring `systemRef.set(payload, { merge: true })`.
 * Only the listed columns are touched; booleans/epochs convert here.
 */
export async function upsertSystemConfigFields(db: D1Db, fields: Row, id = 'global'): Promise<void> {
  const columns = Object.keys(fields);
  if (columns.length === 0) return;
  const convert = (value: unknown): unknown => {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) return value.getTime();
    return value ?? null;
  };
  const existing = await firstRow(db, 'SELECT id FROM system_config WHERE id = ?', id);
  if (existing) {
    await db.prepare(
      `UPDATE system_config SET ${columns.map((column) => `${column} = ?`).join(', ')} WHERE id = ?`
    ).bind(...columns.map((column) => convert(fields[column])), id).run();
    return;
  }
  await db.prepare(
    `INSERT INTO system_config (id${columns.length ? ', ' + columns.join(', ') : ''})
     VALUES (?${columns.length ? ', ' + columns.map(() => '?').join(', ') : ''})`
  ).bind(id, ...columns.map((column) => convert(fields[column]))).run();
}
