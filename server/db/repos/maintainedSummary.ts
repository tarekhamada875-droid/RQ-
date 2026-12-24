/**
 * Maintained summary repo — D1 access for the maintained_summary table
 * (Phase 3 PR 6). PK (garageId, docId): docId is 'current' or
 * `daily_${dateId}` — the same doc ids the Firestore subcollection uses.
 */
import { firstRow, type D1Db, type Row } from './rows';
import { MAINTAINED_SUMMARY_DOC_SPEC, rowToDoc } from '../docShape';

export async function getMaintainedSummaryDoc(
  db: D1Db,
  garageId: string,
  docId: string
): Promise<(Row & { docId: string }) | null> {
  const row = await firstRow(
    db,
    'SELECT * FROM maintained_summary WHERE garageId = ? AND docId = ?',
    garageId, docId
  );
  if (!row) return null;
  return { docId: String(row.docId), ...rowToDoc(row, MAINTAINED_SUMMARY_DOC_SPEC) };
}

export async function getMaintainedSummaryDocs(
  db: D1Db,
  garageIds: string[],
  docId: string
): Promise<Array<Row & { docId: string }>> {
  if (garageIds.length === 0) return [];
  const placeholders = garageIds.map(() => '?').join(', ');
  const result = await db
    .prepare(`SELECT * FROM maintained_summary WHERE garageId IN (${placeholders}) AND docId = ?`)
    .bind(...garageIds, docId)
    .all();
  return (result.results || []).map((row) => ({
    docId: String(row.docId),
    ...rowToDoc(row, MAINTAINED_SUMMARY_DOC_SPEC)
  }));
}

/** Test/seed helper: write an explicit summary row (no merge). */
export async function insertMaintainedSummary(
  db: D1Db,
  garageId: string,
  docId: string,
  fields: Row
): Promise<void> {
  const stamped: Row = { ...fields };
  const extra = (stamped.extra as Row | undefined) ?? {};
  delete stamped.extra;
  const columns = Object.keys(stamped);
  const convert = (value: unknown): unknown => {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value instanceof Date) return value.getTime();
    return value ?? null;
  };
  await db
    .prepare(
      `INSERT INTO maintained_summary (garageId, docId, extraJson${columns.length ? ', ' + columns.join(', ') : ''})
       VALUES (?, ?, ?${columns.length ? ', ' + columns.map(() => '?').join(', ') : ''})`
    )
    .bind(garageId, docId, JSON.stringify(extra), ...columns.map((column) => convert(stamped[column])))
    .run();
}
