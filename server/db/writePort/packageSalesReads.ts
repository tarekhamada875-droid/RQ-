import { firstRow, type D1Db, type Row } from '../repos/rows';

export type PackageSaleEntry = {
  id: string;
  garageId: string;
  garageName: string;
  delegateId: string | null;
  packageName: string;
  days: number;
  priceEgp: number;
  createdAt: number;
};

/**
 * Composite pagination cursor for package_sales lists. Encodes both the
 * timestamp and the row id so the page boundary uses a strict
 * (createdAt DESC, id DESC) ordering and never skips same-millisecond rows.
 *
 * Audit F9: the original cursor was a bare `createdAt` epoch-ms number and
 * the WHERE was `createdAt < ?`. Two sales sharing the same millisecond
 * (rare but possible — `Date.now()` has ms resolution and the admin can
 * fire two activations in the same ms) would be split across a page
 * boundary: the page returned the first one as its last row, emitted
 * `nextCursor = createdAt`, and the next page's `WHERE createdAt < cursor`
 * excluded ALL remaining rows at that same millisecond — they were silently
 * dropped from the history forever.
 *
 * The cursor is opaque to the client (it round-trips `nextCursor`
 * unchanged). Format: `${createdAt}.${id}`.
 */
export function encodePackageSalesCursor(createdAt: number, id: string): string {
  return `${createdAt}.${id}`;
}

export function decodePackageSalesCursor(raw: unknown): { createdAt: number; id: string } | null {
  if (typeof raw !== 'string' || !raw) return null;
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot >= raw.length - 1) return null;
  const createdAt = Number(raw.slice(0, dot));
  const id = raw.slice(dot + 1);
  if (!Number.isFinite(createdAt) || !id || id.length > 128) return null;
  return { createdAt, id };
}

/** Common row→sale mapper for the admin (joined) sales list. */
function saleRowMapper(garageIdFallback: string | null) {
  return (row: Row) => ({
    id: String(row.id),
    garageId: String(row.garageId ?? (garageIdFallback ?? '')),
    garageName: typeof row.garageName === 'string' && row.garageName ? row.garageName : String(row.garageId ?? (garageIdFallback ?? '')),
    delegateId: row.delegateId === null || row.delegateId === undefined ? null : String(row.delegateId),
    packageName: typeof row.packageName === 'string' ? row.packageName : '',
    days: Number(row.days ?? 0),
    priceEgp: Number(row.priceEgp ?? 0),
    createdAt: Number(row.createdAt ?? 0)
  });
}

/**
 * Builds the composite-cursor WHERE clause fragment and bind params. Returns
 * `{ where, params }` where `where` is empty (first page, no cursor) or the
 * strict `(createdAt < ?) OR (createdAt = ? AND id < ?)` guard.
 */
function compositeCursorClause(alias: string | null, cursor: { createdAt: number; id: string } | null): { where: string; params: (number | string)[] } {
  if (!cursor) return { where: '', params: [] };
  const col = alias ? `${alias}.createdAt` : 'createdAt';
  const idCol = alias ? `${alias}.id` : 'id';
  return {
    where: ` WHERE (${col} < ?) OR (${col} = ? AND ${idCol} < ?)`,
    params: [cursor.createdAt, cursor.createdAt, cursor.id]
  };
}

export async function listPackageSalesD1(
  db: D1Db,
  limit = 50,
  cursor: { createdAt: number; id: string } | null = null
): Promise<{ sales: PackageSaleEntry[]; hasMore: boolean; nextCursor: string | null }> {
  const { where, params } = compositeCursorClause('s', cursor);
  const result = await db.prepare(
    `SELECT s.*, g.name AS garageName FROM package_sales s
     LEFT JOIN garages g ON g.id = s.garageId${where}
     ORDER BY s.createdAt DESC, s.id DESC LIMIT ?`
  ).bind(...params, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    sales: page.map(saleRowMapper(null)),
    hasMore,
    nextCursor: hasMore && last ? encodePackageSalesCursor(Number(last.createdAt), String(last.id)) : null
  };
}

export async function totalPackageRevenueD1(db: D1Db): Promise<number> {
  const row = await firstRow(db, 'SELECT COALESCE(SUM(priceEgp), 0) AS total FROM package_sales');
  return Number(row?.total ?? 0);
}

/** One garage's own purchase history (the garage-side charge-history page). */
export async function listGaragePackageSalesD1(
  db: D1Db,
  garageId: string,
  limit = 50,
  cursor: { createdAt: number; id: string } | null = null
): Promise<{ sales: PackageSaleEntry[]; hasMore: boolean; nextCursor: string | null }> {
  const cc = compositeCursorClause(null, cursor);
  // The composite guard is an OR-group; it must stay wrapped in parentheses
  // after AND so it cannot escape the garage scope (AND binds tighter than
  // OR — an unwrapped OR would leak other garages' sales into page 2+).
  const wherePrefix = cc.where ? ` AND (${cc.where.replace(/^\s*WHERE\s*/, '')})` : '';
  const result = await db.prepare(
    `SELECT id, garageId, delegateId, packageId, packageName, days, priceEgp, createdAt
     FROM package_sales WHERE garageId = ?${wherePrefix}
     ORDER BY createdAt DESC, id DESC LIMIT ?`
  ).bind(garageId, ...cc.params, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  const mapper = saleRowMapper(garageId);
  // The garage-side list historically returns the garageId as garageName
  // (the garage already knows its own name); preserve that contract.
  return {
    sales: page.map((row) => ({ ...mapper(row), garageName: garageId })),
    hasMore,
    nextCursor: hasMore && last ? encodePackageSalesCursor(Number(last.createdAt), String(last.id)) : null
  };
}


/** One delegate's own sales history (the delegate-side sales record). */
export async function listDelegatePackageSalesD1(
  db: D1Db,
  delegateId: string,
  limit = 20,
  cursor: { createdAt: number; id: string } | null = null
): Promise<{ sales: Array<PackageSaleEntry & { garageName: string }>; hasMore: boolean; nextCursor: string | null }> {
  const cc = compositeCursorClause('s', cursor);
  // See listGaragePackageSalesD1: the OR-group stays parenthesized so it
  // cannot escape the delegate scope on later pages.
  const wherePrefix = cc.where ? ` AND (${cc.where.replace(/^\s*WHERE\s*/, '')})` : '';
  const result = await db.prepare(
    `SELECT s.*, g.name AS garageName FROM package_sales s
     LEFT JOIN garages g ON g.id = s.garageId
     WHERE s.delegateId = ?${wherePrefix}
     ORDER BY s.createdAt DESC, s.id DESC LIMIT ?`
  ).bind(delegateId, ...cc.params, limit + 1).all();
  const rows = ((result.results || []) as Row[]);
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const last = page.at(-1);
  return {
    sales: page.map((row) => {
      const m = saleRowMapper(null)(row);
      return { ...m, delegateId };
    }),
    hasMore,
    nextCursor: hasMore && last ? encodePackageSalesCursor(Number(last.createdAt), String(last.id)) : null
  };
}
