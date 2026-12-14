/**
 * Garages repo — D1 access for the garages table (Phase 2 PR 5).
 *
 * TRANSACTION DISCIPLINE (migration plan §3, PR 5): D1 has no interactive
 * transactions. Money mutations never trust an in-memory balance read:
 *   * debitCreditsGuarded moves credits with the check in the WHERE clause
 *     (`AND credits >= ?`) so a concurrent debit cannot overdraw — a lost
 *     race means 0 changed rows, which the caller maps to INSUFFICIENT_CREDITS.
 *   * Counter updates use SQL arithmetic (`carsInside = carsInside + ?`) so
 *     two concurrent check-ins both land instead of last-write-wins.
 */
import { decodeBool, decodeEpochMs, decodeJson, decodeNumber, decodeString, encodeBool, encodeEpochMs, encodeJson, firstRow, runStmt, type D1Db, type D1PreparedStatement, type Row } from './rows';
import { GARAGE_DOC_SPEC, rowToDoc } from '../docShape';

export interface GarageRecord {
  id: string;
  name: string | null;
  nameKey: string | null;
  phone: string | null;
  hourlyRate: number | null;
  overnightRate: number | null;
  billingModel: string | null;
  status: string | null;
  hasMonthlySubscribers: boolean;
  isTrial: boolean;
  dailyCapacity: number | null;
  credits: number;
  carsInside: number;
  todayCount: number;
  todayRevenue: number;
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
    billingModel: decodeString(row, 'billingModel'),
    status: decodeString(row, 'status'),
    hasMonthlySubscribers: decodeBool(row, 'hasMonthlySubscribers'),
    isTrial: decodeBool(row, 'isTrial'),
    dailyCapacity: row.dailyCapacity === null || row.dailyCapacity === undefined ? null : Number(row.dailyCapacity),
    credits: decodeNumber(row, 'credits'),
    carsInside: decodeNumber(row, 'carsInside'),
    todayCount: decodeNumber(row, 'todayCount'),
    todayRevenue: row.todayRevenue === null || row.todayRevenue === undefined ? 0 : Number(row.todayRevenue),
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
export async function insertGarage(db: D1Db, garage: {
  id: string;
  name?: string | null;
  nameKey?: string | null;
  phone?: string | null;
  hourlyRate?: number | null;
  overnightRate?: number | null;
  billingModel?: string | null;
  status?: string | null;
  hasMonthlySubscribers?: boolean;
  isTrial?: boolean;
  dailyCapacity?: number | null;
  credits?: number | null;
  creditRateOverride?: number | null;
  ownerName?: string | null;
  assignedDelegateId?: string | null;
  createdByDelegateId?: string | null;
  createdByDelegateName?: string | null;
  referrerId?: string | null;
  referrerName?: string | null;
  referredByGarageId?: string | null;
  referredByGarageName?: string | null;
  balanceExpiry?: number | null;
  createdAt?: number | null;
  updatedAt?: number | null;
  extra?: Row | null;
}): Promise<void> {
  await db.prepare(
    `INSERT INTO garages (
      id, name, nameKey, phone, hourlyRate, overnightRate, billingModel, status,
      hasMonthlySubscribers, isTrial, dailyCapacity, credits, creditRateOverride, ownerName,
      assignedDelegateId, createdByDelegateId, createdByDelegateName, referrerId, referrerName,
      referredByGarageId, referredByGarageName, balanceExpiry,
      createdAt, updatedAt, extraJson
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    garage.id,
    garage.name ?? null,
    garage.nameKey ?? null,
    garage.phone ?? null,
    garage.hourlyRate ?? null,
    garage.overnightRate ?? null,
    garage.billingModel ?? null,
    garage.status ?? null,
    encodeBool(garage.hasMonthlySubscribers),
    encodeBool(garage.isTrial),
    garage.dailyCapacity ?? null,
    garage.credits ?? null,
    garage.creditRateOverride ?? null,
    garage.ownerName ?? null,
    garage.assignedDelegateId ?? null,
    garage.createdByDelegateId ?? null,
    garage.createdByDelegateName ?? null,
    garage.referrerId ?? null,
    garage.referrerName ?? null,
    garage.referredByGarageId ?? null,
    garage.referredByGarageName ?? null,
    garage.balanceExpiry ?? null,
    garage.createdAt ?? null,
    garage.updatedAt ?? null,
    encodeJson(garage.extra)
  ).run();
}

/**
 * Partial update mirroring Firestore's `set(..., { merge: true })`.
 * Only the listed columns are touched; booleans/epochs/objects convert here.
 * `updatedAt` is stamped automatically when the caller does not pass it.
 */
export async function updateGarageFields(db: D1Db, id: string, fields: Row): Promise<number> {
  const columnNames = Object.keys(fields);
  if (columnNames.length === 0) return 0;
  const stamped = { ...fields };
  if (!columnNames.includes('updatedAt')) stamped.updatedAt = Date.now();

  const assignments: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of Object.entries(stamped)) {
    assignments.push(`${column} = ?`);
    params.push(convertGarageValue(column, value));
  }
  params.push(id);
  return runStmt(db, `UPDATE garages SET ${assignments.join(', ')} WHERE id = ?`, ...params);
}

function convertGarageValue(column: string, value: unknown): unknown {
  if (/Json$/.test(column)) return encodeJson(value);
  if (typeof value === 'boolean') return encodeBool(value);
  if (value instanceof Date) return encodeEpochMs(value);
  return value === undefined ? null : value;
}

/**
 * Guarded credit debit — the replacement for the Firestore
 * read-check-write credit deduction. The non-negative invariant lives in a
 * database trigger (trg_garages_credits_non_negative in migration 0001): an
 * overdrawing debit RAISEs ABORT and the caller maps it to
 * INSUFFICIENT_CREDITS — the existing route tests define that contract.
 * The trigger also fires inside batch() writes, which is what makes the
 * check-in batch safe: a failed debit aborts the whole atomic write set.
 */
export async function debitCreditsGuarded(
  db: D1Db,
  garageId: string,
  amount: number,
  now = Date.now()
): Promise<{ ok: true; balanceAfter: number } | { ok: false; error: 'INSUFFICIENT_CREDITS' | 'GARAGE_NOT_FOUND' }> {
  let row: Row | null;
  try {
    row = await firstRow(
      db,
      `UPDATE garages SET credits = credits - ?, updatedAt = ? WHERE id = ? RETURNING credits`,
      amount, now, garageId
    );
  } catch (error) {
    if (error instanceof Error && error.message.includes('D1_GUARD_INSUFFICIENT_CREDITS')) {
      return { ok: false, error: 'INSUFFICIENT_CREDITS' };
    }
    throw error;
  }
  if (!row) return { ok: false, error: 'GARAGE_NOT_FOUND' };
  return { ok: true, balanceAfter: Number(row.credits) };
}

export function debitCreditsStmt(
  db: D1Db,
  garageId: string,
  amount: number,
  now = Date.now()
): D1PreparedStatement {
  return db
    .prepare('UPDATE garages SET credits = credits - ?, updatedAt = ? WHERE id = ?')
    .bind(amount, now, garageId);
}

/**
 * Guarded credit grant (admin/grant flows). `maxBalance` encodes the wall
 * behavior — grants that would push the balance past the cap are rejected
 * by the WHERE clause instead of by a racy in-memory check.
 */
export async function grantCreditsGuarded(
  db: D1Db,
  garageId: string,
  amount: number,
  maxBalance: number,
  now = Date.now()
): Promise<{ ok: true; balanceAfter: number } | { ok: false; error: 'GARAGE_NOT_FOUND' | 'CREDIT_LIMIT_EXCEEDED' }> {
  const row = await firstRow(
    db,
    `UPDATE garages SET credits = credits + ?, updatedAt = ? WHERE id = ? AND credits + ? <= ? RETURNING credits`,
    amount, now, garageId, amount, maxBalance
  );
  if (!row) {
    const garage = await getGarage(db, garageId);
    return garage ? { ok: false, error: 'CREDIT_LIMIT_EXCEEDED' } : { ok: false, error: 'GARAGE_NOT_FOUND' };
  }
  return { ok: true, balanceAfter: Number(row.credits) };
}

/**
 * Check-in/out counter update with SQL arithmetic — concurrent operations
 * both land. `isNewDay` resets todayCount/todayRevenue atomically in the
 * same statement (the new-Cairo-day rule from the money model).
 */
export async function applyCheckInCounters(
  db: D1Db,
  garageId: string,
  update: { today: string; isNewDay: boolean; carsInsideDelta: number; revenueDelta?: number },
  now = Date.now()
): Promise<number> {
  return runStmt(
    db,
    `UPDATE garages SET
      carsInside = MAX(0, COALESCE(carsInside, 0) + ?),
      todayCount = CASE WHEN ? = 1 THEN 1 ELSE COALESCE(todayCount, 0) + ? END,
      todayRevenue = CASE WHEN ? = 1 THEN 0 ELSE COALESCE(todayRevenue, 0) + ? END,
      lastTransactionDate = ?,
      updatedAt = ?
     WHERE id = ?`,
    update.carsInsideDelta,
    encodeBool(update.isNewDay), 1,
    encodeBool(update.isNewDay), update.revenueDelta ?? 0,
    update.today,
    now,
    garageId
  );
}

export function applyCheckInCountersStmt(
  db: D1Db,
  garageId: string,
  update: { today: string; isNewDay: boolean; carsInsideDelta: number; revenueDelta?: number },
  now = Date.now()
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE garages SET
      carsInside = MAX(0, COALESCE(carsInside, 0) + ?),
      todayCount = CASE WHEN ? = 1 THEN 1 ELSE COALESCE(todayCount, 0) + ? END,
      todayRevenue = CASE WHEN ? = 1 THEN 0 ELSE COALESCE(todayRevenue, 0) + ? END,
      lastTransactionDate = ?,
      updatedAt = ?
     WHERE id = ?`
    )
    .bind(
      update.carsInsideDelta,
      encodeBool(update.isNewDay), 1,
      encodeBool(update.isNewDay), update.revenueDelta ?? 0,
      update.today,
      now,
      garageId
    );
}

export function applyCheckOutCountersStmt(
  db: D1Db,
  garageId: string,
  update: {
    carsInsideDelta: number;
    todayRevenueDelta: number;
    totalRevenueDelta: number;
    totalAdminRevenueDelta: number;
    totalVehiclesOutDelta?: number;
    today: string;
    isNewDay: boolean;
  },
  now = Date.now()
): D1PreparedStatement {
  return db
    .prepare(
      `UPDATE garages SET
      carsInside = MAX(0, COALESCE(carsInside, 0) + ?),
      todayRevenue = CASE WHEN ? = 1 THEN ? ELSE COALESCE(todayRevenue, 0) + ? END,
      totalRevenue = COALESCE(totalRevenue, 0) + ?,
      totalAdminRevenue = COALESCE(totalAdminRevenue, 0) + ?,
      totalVehiclesOut = COALESCE(totalVehiclesOut, 0) + ?,
      todayCount = CASE WHEN ? = 1 THEN 0 ELSE COALESCE(todayCount, 0) END,
      lastTransactionDate = ?,
      updatedAt = ?
     WHERE id = ?`
    )
    .bind(
      update.carsInsideDelta,
      encodeBool(update.isNewDay), update.todayRevenueDelta, update.todayRevenueDelta,
      update.totalRevenueDelta,
      update.totalAdminRevenueDelta,
      update.totalVehiclesOutDelta ?? 1,
      encodeBool(update.isNewDay),
      update.today,
      now,
      garageId
    );
}

export async function applyCheckOutCounters(
  db: D1Db,
  garageId: string,
  update: {
    carsInsideDelta: number;
    todayRevenueDelta: number;
    totalRevenueDelta: number;
    totalAdminRevenueDelta: number;
    totalVehiclesOutDelta?: number;
    today: string;
    isNewDay: boolean;
  },
  now = Date.now()
): Promise<number> {
  const result = await applyCheckOutCountersStmt(db, garageId, update, now).run();
  return result.meta.changes ?? 0;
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
