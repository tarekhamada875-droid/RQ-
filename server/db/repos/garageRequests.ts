/**
 * garage_requests repo — D1 access for the invite-a-garage-owner flow (PR K).
 *
 * A garage_request is NOT a garage — it cannot log in, receive credits, or
 * appear in any operational view. It sits in the admin Requests queue until
 * the admin approves (→ createGarageDoor) or rejects (→ status flip, phone
 * freed for re-apply).
 */
import { firstRow, runStmt, type D1Db, type Row } from './rows';

export interface GarageRequestRecord {
  id: string;
  name: string;
  phone: string;
  hourlyRate: number;
  overnightRate: number;
  referredByGarageId: string | null;
  referredByGarageName: string | null;
  pinHash: string;
  pinLookupHash: string;
  pinFastHash: string | null;
  status: string;
  createdAt: number;
  updatedAt: number;
}

function toRecord(row: Row): GarageRequestRecord {
  return {
    id: String(row.id),
    name: String(row.name ?? ''),
    phone: String(row.phone ?? ''),
    hourlyRate: Number(row.hourlyRate ?? 0),
    overnightRate: Number(row.overnightRate ?? 0),
    referredByGarageId: row.referredByGarageId ? String(row.referredByGarageId) : null,
    referredByGarageName: row.referredByGarageName ? String(row.referredByGarageName) : null,
    pinHash: String(row.pinHash ?? ''),
    pinLookupHash: String(row.pinLookupHash ?? ''),
    pinFastHash: row.pinFastHash ? String(row.pinFastHash) : null,
    status: String(row.status ?? 'pending'),
    createdAt: Number(row.createdAt ?? 0),
    updatedAt: Number(row.updatedAt ?? 0),
  };
}

export async function insertGarageRequest(db: D1Db, req: {
  id: string;
  name: string;
  phone: string;
  hourlyRate: number;
  overnightRate: number;
  referredByGarageId: string | null;
  referredByGarageName: string | null;
  pinHash: string;
  pinLookupHash: string;
  pinFastHash: string | null;
  createdAt: number;
  updatedAt: number;
}): Promise<void> {
  await db.prepare(
    `INSERT INTO garage_requests (id, name, phone, hourlyRate, overnightRate, referredByGarageId, referredByGarageName, pinHash, pinLookupHash, pinFastHash, status, createdAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
  ).bind(
    req.id, req.name, req.phone, req.hourlyRate, req.overnightRate,
    req.referredByGarageId, req.referredByGarageName,
    req.pinHash, req.pinLookupHash, req.pinFastHash,
    req.createdAt, req.updatedAt
  ).run();
}

export async function findPendingRequestByPhone(db: D1Db, phone: string): Promise<GarageRequestRecord | null> {
  const row = await firstRow(db, "SELECT * FROM garage_requests WHERE phone = ? AND status = 'pending'", phone);
  return row ? toRecord(row) : null;
}

export async function findRequestByPhone(db: D1Db, phone: string): Promise<GarageRequestRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM garage_requests WHERE phone = ? ORDER BY createdAt DESC LIMIT 1', phone);
  return row ? toRecord(row) : null;
}

export async function getGarageRequest(db: D1Db, id: string): Promise<GarageRequestRecord | null> {
  const row = await firstRow(db, 'SELECT * FROM garage_requests WHERE id = ?', id);
  return row ? toRecord(row) : null;
}

export async function listPendingGarageRequests(db: D1Db, limit: number): Promise<GarageRequestRecord[]> {
  const result = await db.prepare(
    "SELECT * FROM garage_requests WHERE status = 'pending' ORDER BY createdAt DESC LIMIT ?"
  ).bind(limit).all();
  return (result.results || []).map(toRecord);
}

export async function updateGarageRequestStatus(db: D1Db, id: string, status: string, now: number): Promise<number> {
  return runStmt(db, 'UPDATE garage_requests SET status = ?, updatedAt = ? WHERE id = ?', status, now, id);
}

export async function countReferralsByGarage(db: D1Db, referrerGarageId: string): Promise<{ invitedCount: number; waitingFirstPurchase: number }> {
  const row = await firstRow(
    db,
    "SELECT COUNT(*) AS total, SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending FROM garage_requests WHERE referredByGarageId = ?",
    referrerGarageId
  );
  const total = Number((row as Record<string, unknown> | null)?.total ?? 0);
  const pending = Number((row as Record<string, unknown> | null)?.pending ?? 0);
  return { invitedCount: total, waitingFirstPurchase: pending };
}
