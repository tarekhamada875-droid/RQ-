/**
 * Vehicles repo — D1 access for the vehicles table (Phase 2 PR 5).
 * Vehicles are a garage subcollection: PK (garageId, id) where id is the
 * raw plate string — the same doc id Firestore uses today.
 */
import { decodeBool, decodeEpochMs, decodeJson, decodeString, encodeBool, encodeEpochMs, encodeJson, firstRow, runStmt, type D1Db, type D1PreparedStatement, type Row } from './rows';
import { VEHICLE_DOC_SPEC, rowToDoc } from '../docShape';

export interface VehicleRecord {
  garageId: string;
  id: string;
  plate: string | null;
  plateNumber: string | null;
  plateNumberRaw: string | null;
  type: string | null;
  status: string | null;
  isSubscriber: boolean;
  entryTime: number | null;
  exitTime: number | null;
  totalCost: number | null;
  staffId: string | null;
  staffName: string | null;
  enteredByUid: string | null;
  enteredByEntityId: string | null;
  enteredByRole: string | null;
  operationId: string | null;
  operationVersion: number | null;
  creditDebit: Row | null;
  raw: Row;
}

function toVehicleRecord(row: Row): VehicleRecord {
  return {
    garageId: String(row.garageId),
    id: String(row.id),
    plate: decodeString(row, 'plate'),
    plateNumber: decodeString(row, 'plateNumber'),
    plateNumberRaw: decodeString(row, 'plateNumberRaw'),
    type: decodeString(row, 'type'),
    status: decodeString(row, 'status'),
    isSubscriber: decodeBool(row, 'isSubscriber'),
    entryTime: decodeEpochMs(row, 'entryTime'),
    exitTime: decodeEpochMs(row, 'exitTime'),
    totalCost: row.totalCost === null || row.totalCost === undefined ? null : Number(row.totalCost),
    staffId: decodeString(row, 'staffId'),
    staffName: decodeString(row, 'staffName'),
    enteredByUid: decodeString(row, 'enteredByUid'),
    enteredByEntityId: decodeString(row, 'enteredByEntityId'),
    enteredByRole: decodeString(row, 'enteredByRole'),
    operationId: decodeString(row, 'operationId'),
    operationVersion: row.operationVersion === null || row.operationVersion === undefined ? null : Number(row.operationVersion),
    creditDebit: decodeJson<Row>(row, 'creditDebitJson'),
    raw: row
  };
}

export async function getVehicle(db: D1Db, garageId: string, vehicleId: string): Promise<VehicleRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM vehicles WHERE garageId = ? AND id = ?', garageId, vehicleId);
  return row ? toVehicleRecord(row) : null;
}

/** Canonical-plate fallback lookup — plateNumberRaw is the doc id mirror. */
export async function findVehicleByPlateRaw(db: D1Db, garageId: string, plateRaw: string): Promise<VehicleRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM vehicles WHERE garageId = ? AND plateNumberRaw = ?', garageId, plateRaw);
  return row ? toVehicleRecord(row) : null;
}

export async function queryVehiclesByStatus(db: D1Db, garageId: string, status: string): Promise<VehicleRecord[]> {
  const result = await db.prepare('SELECT * FROM vehicles WHERE garageId = ? AND status = ? ORDER BY entryTime DESC').bind(garageId, status).all();
  return (result.results || []).map(toVehicleRecord);
}


/**
 * Upsert mirroring Firestore's `set(..., { merge: true })` on the vehicle
 * doc: provided fields are written, omitted columns keep their values.
 * The credit debit nested map goes into creditDebitJson (a REAL amount plus
 * the ledger entry id — the money audit trail).
 */
export function upsertVehicleStmt(db: D1Db, garageId: string, vehicleId: string, fields: Row): D1PreparedStatement {
  const merged: Row = {
    garageId,
    id: vehicleId,
    ...fields
  };
  if (fields.plateNumberRaw === undefined) merged.plateNumberRaw = fields.plateNumberRaw ?? vehicleId;
  if (merged.plateNumberRaw === undefined || merged.plateNumberRaw === null) merged.plateNumberRaw = vehicleId;

  const converted: Row = {};
  for (const [column, value] of Object.entries(merged)) {
    converted[column] = /Json$/.test(column)
      ? encodeJson(value)
      : typeof value === 'boolean'
        ? encodeBool(value)
        : value instanceof Date
          ? encodeEpochMs(value)
          : value === undefined ? null : value;
  }

  const columns = Object.keys(converted);
  const placeholders = columns.map(() => '?').join(', ');
  const updates = columns
    .filter((column) => column !== 'garageId' && column !== 'id')
    .map((column) => `${column} = excluded.${column}`);
  const conflictUpdates = updates.length > 0
    ? `DO UPDATE SET ${updates.join(', ')}`
    : 'DO NOTHING';

  return db.prepare(
    `INSERT INTO vehicles (${columns.join(', ')}) VALUES (${placeholders})
     ON CONFLICT (garageId, id) ${conflictUpdates}`
  ).bind(...columns.map((column) => converted[column]));
}

export async function upsertVehicle(db: D1Db, garageId: string, vehicleId: string, fields: Row): Promise<void> {
  await upsertVehicleStmt(db, garageId, vehicleId, fields).run();
}

export function deleteVehicleStmt(db: D1Db, garageId: string, vehicleId: string): D1PreparedStatement {
  return db.prepare('DELETE FROM vehicles WHERE garageId = ? AND id = ?').bind(garageId, vehicleId);
}

export async function deleteVehicle(db: D1Db, garageId: string, vehicleId: string): Promise<number> {
  const result = await deleteVehicleStmt(db, garageId, vehicleId).run();
  return result.meta.changes ?? 0;
}

/**
 * Status transition with the precondition in the WHERE clause — the D1
 * replacement for the Firestore read-validate-write pattern on check-in /
 * check-out. Returns false when the vehicle was not in the expected state
 * (the caller maps that to VEHICLE_ALREADY_INSIDE / VEHICLE_ALREADY_OUTSIDE).
 */
export async function transitionVehicleStatus(
  db: D1Db,
  garageId: string,
  vehicleId: string,
  fromStatus: string,
  toStatus: string,
  extraFields: Row = {}
): Promise<boolean> {
  const assignments = ['status = ?'];
  const params: unknown[] = [toStatus];
  for (const [column, value] of Object.entries(extraFields)) {
    assignments.push(`${column} = ?`);
    params.push(
      /Json$/.test(column)
        ? encodeJson(value)
        : typeof value === 'boolean'
          ? encodeBool(value)
          : value instanceof Date
            ? encodeEpochMs(value)
            : value === undefined ? null : value
    );
  }
  params.push(garageId, vehicleId, fromStatus);
  const changes = await runStmt(
    db,
    `UPDATE vehicles SET ${assignments.join(', ')} WHERE garageId = ? AND id = ? AND status = ?`,
    ...params
  );
  return changes > 0;
}

// ── Read-port helpers (Phase 3 PR 6) — return Firestore doc shapes ──────────

export interface VehiclesInsidePage {
  docs: Array<Row & { id: string }>;
  truncated: boolean;
}

/**
 * The inside-vehicles screen: newest 1000 `inside` docs ordered by entryTime
 * desc — the cap drops the OLDEST entries, never the freshest (audit fix
 * 2026-11-21). `truncated` mirrors the Firestore `snap.size >= 1000` probe.
 */
export async function listVehiclesInside(
  db: D1Db,
  garageId: string,
  limit = 1000
): Promise<VehiclesInsidePage> {
  const result = await db
    .prepare('SELECT * FROM vehicles WHERE garageId = ? AND status = ? ORDER BY entryTime DESC LIMIT ?')
    .bind(garageId, 'inside', limit)
    .all();
  const rows = result.results || [];
  return {
    docs: rows.map((row) => ({ id: String(row.id), ...rowToDoc(row, VEHICLE_DOC_SPEC) })),
    truncated: rows.length >= limit
  };
}

/** The by-plate BFF door: the vehicle doc id IS the normalized plate raw. */
export async function getVehicleDoc(db: D1Db, garageId: string, vehicleId: string): Promise<(Row & { id: string }) | null> {
  const row = await firstRow(db, 'SELECT * FROM vehicles WHERE garageId = ? AND id = ?', garageId, vehicleId);
  return row ? { id: String(row.id), ...rowToDoc(row, VEHICLE_DOC_SPEC) } : null;
}
