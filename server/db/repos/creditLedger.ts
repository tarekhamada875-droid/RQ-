/**
 * Credit ledger repo — D1 access for the credit_ledger table (Phase 2 PR 5).
 * The ledger is append-only: every credit movement (debits, grants,
 * referral awards, recharges) is one INSERT. The idempotencyKey column is
 * indexed so audit tools can match ledger entries to idempotency records.
 */
import { decodeBool, decodeEpochMs, decodeJson, decodeNumber, decodeString, encodeBool, firstRow, type D1Db, type Row } from './rows';

export interface CreditLedgerEntry {
  id: string;
  garageId: string | null;
  garageName: string | null;
  kind: string | null;
  amount: number;
  balanceBefore: number | null;
  balanceAfter: number | null;
  actorUid: string | null;
  actorRole: string | null;
  reason: string | null;
  occurredAt: string | null;
  idempotencyKey: string | null;
  source: string | null;
  paymentConfirmed: boolean;
  paymentAmountEgp: number | null;
  referredGarageId: string | null;
  extra: Row | null;
  createdAt: number | null;
}

function toLedgerEntry(row: Row): CreditLedgerEntry {
  return {
    id: String(row.id),
    garageId: decodeString(row, 'garageId'),
    garageName: decodeString(row, 'garageName'),
    kind: decodeString(row, 'kind'),
    amount: decodeNumber(row, 'amount'),
    balanceBefore: row.balanceBefore === null || row.balanceBefore === undefined ? null : Number(row.balanceBefore),
    balanceAfter: row.balanceAfter === null || row.balanceAfter === undefined ? null : Number(row.balanceAfter),
    actorUid: decodeString(row, 'actorUid'),
    actorRole: decodeString(row, 'actorRole'),
    reason: decodeString(row, 'reason'),
    occurredAt: decodeString(row, 'occurredAt'),
    idempotencyKey: decodeString(row, 'idempotencyKey'),
    source: decodeString(row, 'source'),
    paymentConfirmed: decodeBool(row, 'paymentConfirmed'),
    paymentAmountEgp: row.paymentAmountEgp === null || row.paymentAmountEgp === undefined ? null : Number(row.paymentAmountEgp),
    referredGarageId: decodeString(row, 'referredGarageId'),
    extra: decodeJson<Row>(row, 'extraJson'),
    createdAt: decodeEpochMs(row, 'createdAt')
  };
}

export async function insertLedgerEntry(db: D1Db, entry: CreditLedgerEntry): Promise<void> {
  await db.prepare(
    `INSERT INTO credit_ledger (id, garageId, garageName, kind, amount, balanceBefore, balanceAfter,
       actorUid, actorRole, reason, occurredAt, idempotencyKey, source, paymentConfirmed,
       paymentAmountEgp, referredGarageId, extraJson, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    entry.id,
    entry.garageId,
    entry.garageName,
    entry.kind,
    entry.amount,
    entry.balanceBefore,
    entry.balanceAfter,
    entry.actorUid,
    entry.actorRole,
    entry.reason,
    entry.occurredAt,
    entry.idempotencyKey,
    entry.source,
    encodeBool(entry.paymentConfirmed),
    entry.paymentAmountEgp,
    entry.referredGarageId,
    entry.extra ? JSON.stringify(entry.extra) : null,
    entry.createdAt ?? Date.now()
  ).run();
}

export async function getLedgerEntry(db: D1Db, id: string): Promise<CreditLedgerEntry | null> {
  const row = await firstRow(db, 'SELECT * FROM credit_ledger WHERE id = ?', id);
  return row ? toLedgerEntry(row) : null;
}

export async function listLedgerByGarage(db: D1Db, garageId: string, limit = 50): Promise<CreditLedgerEntry[]> {
  const result = await db
    .prepare('SELECT * FROM credit_ledger WHERE garageId = ? ORDER BY createdAt DESC LIMIT ?')
    .bind(garageId, limit)
    .all();
  return (result.results || []).map(toLedgerEntry);
}

export async function countLedgerEntriesByKey(db: D1Db, idempotencyKey: string): Promise<number> {
  const row = await firstRow(db, 'SELECT COUNT(*) AS n FROM credit_ledger WHERE idempotencyKey = ?', idempotencyKey);
  return row ? Number(row.n) : 0;
}
