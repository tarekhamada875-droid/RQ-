/**
 * Delegates repo — D1 access for the delegates table (Phase 3 PR 6).
 */
import { firstRow, type D1Db, type D1PreparedStatement, type D1Guard, type Row } from './rows';
import { DELEGATE_DOC_SPEC, rowToDoc } from '../docShape';

export interface DelegatesPage {
  docs: Array<Row & { id: string }>;
  hasMore: boolean;
}

/**
 * Paginated delegates list ordered by (createdAt DESC, id DESC) — the same
 * cursor contract as the Firestore `orderBy('createdAt','desc').orderBy('__name__','desc')`
 * page: cursor is (createdAtMillis, id), page size N fetches N+1 to probe.
 */
export async function listDelegatesPage(
  db: D1Db,
  pageSize: number,
  cursor: { createdAt: number; id: string } | null
): Promise<DelegatesPage> {
  const params: unknown[] = [];
  let where = '';
  if (cursor) {
    where = 'WHERE (createdAt < ?) OR (createdAt = ? AND id < ?)';
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM delegates ${where} ORDER BY createdAt DESC, id DESC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, DELEGATE_DOC_SPEC) })),
    hasMore
  };
}

export async function getDelegate(db: D1Db, id: string): Promise<(Row & { id: string }) | null> {
  const row = await firstRow(db, 'SELECT * FROM delegates WHERE id = ?', id);
  return row ? { id: String(row.id), ...rowToDoc(row, DELEGATE_DOC_SPEC) } : null;
}

export interface DelegateInsert {
  id: string;
  name?: string | null;
  phone?: string | null;
  status?: string | null;
  totalCommissionEarned?: number | null;
  totalRechargedAmount?: number | null;
  lastSettledAt?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  extra?: Row | null;
}

export function insertDelegateStmt(db: D1Db, delegate: DelegateInsert, guard?: D1Guard): D1PreparedStatement {
  const values = [
    delegate.id,
    delegate.name ?? null,
    delegate.phone ?? null,
    delegate.status ?? null,
    delegate.totalCommissionEarned ?? null,
    delegate.totalRechargedAmount ?? null,
    delegate.lastSettledAt ?? null,
    delegate.createdAt ?? null,
    delegate.updatedAt ?? null,
    delegate.extra ? JSON.stringify(delegate.extra) : null
  ];
  const columns = 'id, name, phone, status, totalCommissionEarned, totalRechargedAmount, lastSettledAt, createdAt, updatedAt, extraJson';
  const placeholders = values.map(() => '?').join(', ');
  if (guard) {
    return db.prepare(`INSERT INTO delegates (${columns}) SELECT ${placeholders} WHERE ${guard.sql}`)
      .bind(...values, ...guard.params);
  }
  return db.prepare(`INSERT INTO delegates (${columns}) VALUES (${placeholders})`).bind(...values);
}

export async function insertDelegate(db: D1Db, delegate: DelegateInsert): Promise<void> {
  await insertDelegateStmt(db, delegate).run();
}
