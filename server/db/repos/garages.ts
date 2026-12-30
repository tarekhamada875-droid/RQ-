/**
 * Garages repo — D1 access for the garages table (Phase 2 PR 5).
 *
 * D1 has no interactive transactions; mutations are single statements.
 */
import { decodeBool, decodeEpochMs, decodeJson, decodeNumber, decodeString, encodeBool, encodeEpochMs, encodeJson, firstRow, type D1Db, type D1PreparedStatement, type D1Guard, type Row } from './rows';
import { GARAGE_DOC_SPEC, rowToDoc } from '../docShape';
import { normalizeArabicNameKey } from '../../garageIdentity';

const LEGACY_NAME_KEY_PAGE_SIZE = 100;
const MAX_LEGACY_NAME_KEY_SCAN_ROWS = 500;

export interface GarageRecord {
  id: string;
  name: string | null;
  nameKey: string | null;
  phone: string | null;
  hourlyRate: number | null;
  overnightRate: number | null;
  status: string | null;
  hasMonthlySubscribers: boolean;
  isTrial: boolean;
  dailyCapacity: number | null;
  packageEndsAt: number | null;
  packageId: string | null;
  packageName: string | null;
  carsInside: number;
  totalRevenue: number;
  totalAdminRevenue: number;
  totalVehiclesOut: number;
  isLocked: boolean;
  lockReason: string | null;
  isSuspended: boolean;
  isMaintenanceMode: boolean;
  maintenanceMessage: string | null;
  assignedDelegateId: string | null;
  lastTransactionDate: string | null;
  deletionStartedAt: number | null;
  deletionStartedBy: string | null;
  isDeleting: boolean;
  createdAt: number | null;
  updatedAt: number | null;
  extra: Row | null;
  raw: Row;
}

function toGarageRecord(row: Row): GarageRecord {
  return {
    id: String(row.id),
    name: decodeString(row, 'name'),
    nameKey: decodeString(row, 'nameKey'),
    phone: decodeString(row, 'phone'),
    hourlyRate: row.hourlyRate === null || row.hourlyRate === undefined ? null : Number(row.hourlyRate),
    overnightRate: row.overnightRate === null || row.overnightRate === undefined ? null : Number(row.overnightRate),
    status: decodeString(row, 'status'),
    hasMonthlySubscribers: decodeBool(row, 'hasMonthlySubscribers'),
    isTrial: decodeBool(row, 'isTrial'),
    dailyCapacity: row.dailyCapacity === null || row.dailyCapacity === undefined ? null : Number(row.dailyCapacity),
    packageEndsAt: decodeEpochMs(row, 'packageEndsAt'),
    packageId: decodeString(row, 'packageId'),
    packageName: decodeString(row, 'packageName'),
    carsInside: decodeNumber(row, 'carsInside'),
    totalRevenue: row.totalRevenue === null || row.totalRevenue === undefined ? 0 : Number(row.totalRevenue),
    totalAdminRevenue: row.totalAdminRevenue === null || row.totalAdminRevenue === undefined ? 0 : Number(row.totalAdminRevenue),
    totalVehiclesOut: decodeNumber(row, 'totalVehiclesOut'),
    isLocked: decodeBool(row, 'isLocked'),
    lockReason: decodeString(row, 'lockReason'),
    isSuspended: decodeBool(row, 'isSuspended'),
    isMaintenanceMode: decodeBool(row, 'isMaintenanceMode'),
    maintenanceMessage: decodeString(row, 'maintenanceMessage'),
    assignedDelegateId: decodeString(row, 'assignedDelegateId'),
    lastTransactionDate: decodeString(row, 'lastTransactionDate'),
    deletionStartedAt: decodeEpochMs(row, 'deletionStartedAt'),
    deletionStartedBy: decodeString(row, 'deletionStartedBy'),
    isDeleting: decodeBool(row, 'isDeleting'),
    createdAt: decodeEpochMs(row, 'createdAt'),
    updatedAt: decodeEpochMs(row, 'updatedAt'),
    extra: decodeJson<Row>(row, 'extraJson'),
    raw: row
  };
}

export async function getGarage(db: D1Db, id: string): Promise<GarageRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM garages WHERE id = ?', id);
  return row ? toGarageRecord(row) : null;
}

export async function findGarageByNameKey(db: D1Db, nameKey: string): Promise<GarageRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM garages WHERE nameKey = ?', nameKey);
  return row ? toGarageRecord(row) : null;
}

export async function findGarageByPhone(db: D1Db, phone: string): Promise<GarageRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM garages WHERE phone = ?', phone);
  return row ? toGarageRecord(row) : null;
}

/**
 * Insert a garage. Columns not provided stay NULL — the extraJson column
 * catches any field without a dedicated column (see migration 0001 header).
 */
export interface GarageInsert {
  id: string;
  name?: string | null;
  nameKey?: string | null;
  phone?: string | null;
  hourlyRate?: number | null;
  overnightRate?: number | null;
  status?: string | null;
  hasMonthlySubscribers?: boolean;
  isTrial?: boolean;
  dailyCapacity?: number | null;
  packageEndsAt?: number | null;
  packageId?: string | null;
  packageName?: string | null;
  ownerName?: string | null;
  assignedDelegateId?: string | null;
  createdByDelegateId?: string | null;
  createdByDelegateName?: string | null;
  referrerId?: string | null;
  referrerName?: string | null;
  referredByGarageId?: string | null;
  referredByGarageName?: string | null;
  referredAt?: number | null;
  referralRewardDaysGranted?: number | null;
  delegateBonusCount?: number | null;
  balanceExpiry?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  extra?: Row | null;
}

export function insertGarageStmt(db: D1Db, garage: GarageInsert, guard?: D1Guard): D1PreparedStatement {
  const values = [
    garage.id,
    garage.name ?? null,
    garage.nameKey ?? null,
    garage.phone ?? null,
    garage.hourlyRate ?? null,
    garage.overnightRate ?? null,
    garage.status ?? null,
    encodeBool(garage.hasMonthlySubscribers),
    encodeBool(garage.isTrial),
    garage.dailyCapacity ?? null,
    garage.packageEndsAt ?? null,
    garage.packageId ?? null,
    garage.packageName ?? null,
    garage.ownerName ?? null,
    garage.assignedDelegateId ?? null,
    garage.createdByDelegateId ?? null,
    garage.createdByDelegateName ?? null,
    garage.referrerId ?? null,
    garage.referrerName ?? null,
    garage.referredByGarageId ?? null,
    garage.referredByGarageName ?? null,
    garage.referredAt ?? null,
    garage.referralRewardDaysGranted ?? 0,
    garage.delegateBonusCount ?? 0,
    garage.balanceExpiry ?? null,
    garage.createdAt ?? null,
    garage.updatedAt ?? null,
    encodeJson(garage.extra)
  ];
  const columns = `id, name, nameKey, phone, hourlyRate, overnightRate, status,
    hasMonthlySubscribers, isTrial, dailyCapacity, packageEndsAt, packageId, packageName, ownerName,
    assignedDelegateId, createdByDelegateId, createdByDelegateName, referrerId, referrerName,
    referredByGarageId, referredByGarageName, referredAt, referralRewardDaysGranted, delegateBonusCount, balanceExpiry,
    createdAt, updatedAt, extraJson`;
  const placeholders = values.map(() => '?').join(', ');
  if (guard) {
    return db.prepare(`INSERT INTO garages (${columns}) SELECT ${placeholders} WHERE ${guard.sql}`)
      .bind(...values, ...guard.params);
  }
  return db.prepare(`INSERT INTO garages (${columns}) VALUES (${placeholders})`).bind(...values);
}

export async function insertGarage(db: D1Db, garage: GarageInsert): Promise<void> {
  await insertGarageStmt(db, garage).run();
}

/**
 * Partial update mirroring Firestore's `set(..., { merge: true })`.
 * Only the listed columns are touched; booleans/epochs/objects convert here.
 * `updatedAt` is stamped automatically when the caller does not pass it.
 */
export function updateGarageFieldsStmt(
  db: D1Db,
  id: string,
  fields: Row,
  guard?: D1Guard
): D1PreparedStatement | null {
  const columnNames = Object.keys(fields);
  if (columnNames.length === 0) return null;
  const stamped = { ...fields };
  if (!columnNames.includes('updatedAt')) stamped.updatedAt = Date.now();

  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of Object.entries(stamped)) {
    assignments.push(`${column} = ?`);
    params.push(convertGarageValue(column, value));
  }
  params.push(id, ...(guard?.params ?? []));
  const where = guard ? ` AND ${guard.sql}` : '';
  return db.prepare(`UPDATE garages SET ${assignments.join(', ')} WHERE id = ?${where}`).bind(...params);
}

export async function updateGarageFields(db: D1Db, id: string, fields: Row): Promise<number> {
  const statement = updateGarageFieldsStmt(db, id, fields);
  if (!statement) return 0;
  const result = await statement.run();
  return result.meta.changes ?? 0;
}

export function nameKeyBackfillStmt(db: D1Db, id: string, nameKey: string): D1PreparedStatement {
  return db.prepare(
    `UPDATE garages SET nameKey = ?, updatedAt = ? WHERE id = ? AND (nameKey IS NULL OR nameKey = '')`
  ).bind(nameKey, Date.now(), id);
}

function convertGarageValue(column: string, value: unknown): unknown {
  if (/Json$/.test(column)) return encodeJson(value);
  if (typeof value === 'boolean') return encodeBool(value);
  if (value instanceof Date) return encodeEpochMs(value);
  return value === undefined ? null : value;
}

// ── Read-port helpers (Phase 3 PR 6) — return Firestore doc shapes ──────────

export async function getGarageDoc(db: D1Db, id: string): Promise<(Row & { id: string }) | null> {
  const row = await firstRow(db, 'SELECT * FROM garages WHERE id = ?', id);
  return row ? { id: String(row.id), ...rowToDoc(row, GARAGE_DOC_SPEC) } : null;
}

export interface GaragesPage {
  docs: Array<Row & { id: string }>;
  hasMore: boolean;
}

/**
 * The admin/delegate garage list page. Firestore orders by __name__ desc, so
 * the D1 page walks ids descending; createdByDelegateId mirrors the
 * delegate-scoped `where('createdByDelegateId','==',...)` filter.
 */
export async function listGaragesPage(
  db: D1Db,
  pageSize: number,
  cursorId: string | null,
  createdByDelegateId: string | null
): Promise<GaragesPage> {
  const params: unknown[] = [];
  const conds: string[] = [];
  if (createdByDelegateId !== null) {
    conds.push('createdByDelegateId = ?');
    params.push(createdByDelegateId);
  }
  if (cursorId) {
    conds.push('id < ?');
    params.push(cursorId);
  }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM garages ${where} ORDER BY id DESC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, GARAGE_DOC_SPEC) })),
    hasMore
  };
}

/**
 * The delegate-dashboard garage page (financialRoutes Handler 7): garages
 * filtered by createdByDelegateId or referrerId, ordered by
 * (createdAt DESC, id DESC) — the same cursor contract as the Firestore
 * `orderBy('createdAt','desc').orderBy('__name__','desc')` page.
 */
export async function listGaragesByDelegateFieldPage(
  db: D1Db,
  field: 'createdByDelegateId' | 'referrerId',
  delegateId: string,
  pageSize: number,
  cursor: { createdAt: number; id: string } | null
): Promise<GaragesPage> {
  const params: unknown[] = [delegateId];
  let where = `WHERE ${field} = ?`;
  if (cursor) {
    where += ' AND ((createdAt < ?) OR (createdAt = ? AND id < ?))';
    params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM garages ${where} ORDER BY createdAt DESC, id DESC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, GARAGE_DOC_SPEC) })),
    hasMore
  };
}

async function listGaragesMissingNameKeyPage(
  db: D1Db,
  afterId: string | null,
  limit: number
): Promise<Array<Row & { id: string }>> {
  const boundedLimit = Math.max(1, Math.min(LEGACY_NAME_KEY_PAGE_SIZE, Math.floor(limit)));
  const cursorClause = afterId === null ? '' : 'AND id > ?';
  const params = afterId === null ? [boundedLimit] : [afterId, boundedLimit];
  const result = await db.prepare(
    `SELECT * FROM garages
     WHERE (nameKey IS NULL OR nameKey = '') AND name IS NOT NULL
       ${cursorClause}
     ORDER BY id ASC
     LIMIT ?`
  ).bind(...params).all();
  return (result.results || []).map((row) => ({ id: String(row.id), ...rowToDoc(row, GARAGE_DOC_SPEC) }));
}

export async function findLegacyGarageNameKeyMatches(
  db: D1Db,
  matches: (nameKey: string) => boolean,
  maxRows = MAX_LEGACY_NAME_KEY_SCAN_ROWS
): Promise<Array<Row & { id: string }>> {
  const found: Array<Row & { id: string }> = [];
  let afterId: string | null = null;
  let scanned = 0;
  const scanLimit = Math.max(0, Math.floor(maxRows));

  while (scanned < scanLimit) {
    const limit = Math.min(LEGACY_NAME_KEY_PAGE_SIZE, scanLimit - scanned);
    const page = await listGaragesMissingNameKeyPage(db, afterId, limit);
    for (const row of page) {
      const nameKey = normalizeArabicNameKey(row.name);
      if (nameKey && matches(nameKey)) {
        found.push({ ...row, nameKey });
      }
    }
    scanned += page.length;
    if (page.length < limit) return found;
    afterId = String(page[page.length - 1].id);
  }

  const remaining = await listGaragesMissingNameKeyPage(db, afterId, 1);
  if (remaining.length === 0) return found;
  const error = new Error('LEGACY_NAME_KEY_BACKFILL_PENDING') as Error & { statusCode: number };
  error.statusCode = 503;
  throw error;
}

/** Search-mode prefix range scan (nameKey or phone) — capped by the caller. */
export async function searchGaragesByPrefix(
  db: D1Db,
  field: 'nameKey' | 'phone',
  prefix: string,
  limit: number
): Promise<Array<Row & { id: string }>> {
  const result = await db
    .prepare(`SELECT * FROM garages WHERE ${field} >= ? AND ${field} <= ? LIMIT ?`)
    .bind(prefix, `${prefix}\uf8ff`, limit)
    .all();
  return (result.results || []).map((row) => ({ id: String(row.id), ...rowToDoc(row, GARAGE_DOC_SPEC) }));
}
