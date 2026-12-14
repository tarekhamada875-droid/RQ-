/**
 * Credit ledger repo — D1 access for the credit_ledger table (Phase 2 PR 5).
 * The ledger is append-only: every credit movement (debits, grants,
 * referral awards, recharges) is one INSERT. The idempotencyKey column is
 * indexed so audit tools can match ledger entries to idempotency records.
 */
import { decodeBool, decodeEpochMs, decodeJson, decodeNumber, decodeString, encodeBool, firstRow, type D1Db, type D1PreparedStatement, type Row } from './rows';
import { CREDIT_LEDGER_DOC_SPEC, rowToDoc } from '../docShape';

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

export type NewCreditLedgerEntry = { id: string } & Partial<Omit<CreditLedgerEntry, 'id'>>;

export function insertLedgerEntryStmt(db: D1Db, entry: NewCreditLedgerEntry): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO credit_ledger (id, garageId, garageName, kind, amount, balanceBefore, balanceAfter,
       actorUid, actorRole, reason, occurredAt, idempotencyKey, source, paymentConfirmed,
       paymentAmountEgp, referredGarageId, extraJson, createdAt)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    entry.id,
    entry.garageId ?? null,
    entry.garageName ?? null,
    entry.kind ?? null,
    entry.amount ?? null,
    entry.balanceBefore ?? null,
    entry.balanceAfter ?? null,
    entry.actorUid ?? null,
    entry.actorRole ?? null,
    entry.reason ?? null,
    entry.occurredAt ?? null,
    entry.idempotencyKey ?? null,
    entry.source ?? null,
    encodeBool(entry.paymentConfirmed ?? false),
    entry.paymentAmountEgp ?? null,
    entry.referredGarageId ?? null,
    entry.extra ? JSON.stringify(entry.extra) : null,
    entry.createdAt ?? Date.now()
  );
}

export async function insertLedgerEntry(db: D1Db, entry: NewCreditLedgerEntry): Promise<void> {
  await insertLedgerEntryStmt(db, entry).run();
}

/**
 * Find a committed debit ledger row for an idempotency key. Used by the
 * check-in door's stale-claim self-heal: an interrupted attempt may have
 * committed the guarded debit before dying, and the retry must NOT debit
 * twice — the ledger row is the receipt that it already happened.
 */
export async function findDebitLedgerEntryByKey(
  db: D1Db,
  garageId: string,
  idempotencyKey: string,
  reason: string
): Promise<CreditLedgerEntry | null> {
  const row = await firstRow(
    db,
    `SELECT * FROM credit_ledger WHERE garageId = ? AND idempotencyKey = ? AND reason = ? ORDER BY createdAt DESC LIMIT 1`,
    garageId, idempotencyKey, reason
  );
  return row ? toLedgerEntry(row) : null;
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

export interface LedgerPage {
  docs: Array<Row & { id: string }>;
  hasMore: boolean;
}

/**
 * Paged paid-grant ledger rows ordered by (occurredAt DESC, id DESC) — the
 * income history door's cursor contract (occurredAt is TEXT ISO, so string
 * comparison matches the Firestore orderBy semantics).
 */
export async function listPaidGrantsPage(
  db: D1Db,
  pageSize: number,
  cursor: { occurredAt: string; id: string } | null
): Promise<LedgerPage> {
  const params: unknown[] = [];
  let where = "WHERE kind = 'paid_grant'";
  if (cursor) {
    where += ' AND ((occurredAt < ?) OR (occurredAt = ? AND id < ?))';
    params.push(cursor.occurredAt, cursor.occurredAt, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM credit_ledger ${where} ORDER BY occurredAt DESC, id DESC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, CREDIT_LEDGER_DOC_SPEC) })),
    hasMore
  };
}

/** The income history door's legacy-name resolution: one indexed lookup. */
export async function resolveGarageNames(db: D1Db, garageIds: string[]): Promise<Map<string, string>> {
  const nameById = new Map<string, string>();
  for (const garageId of garageIds) {
    const row = await firstRow(db, 'SELECT name FROM garages WHERE id = ?', garageId);
    if (row && row.name !== null && row.name !== undefined) nameById.set(garageId, String(row.name));
  }
  return nameById;
}

export interface LedgerByGaragePage {
  docs: Array<Row & { id: string }>;
  hasMore: boolean;
}

/**
 * The per-garage credit-ledger page, ordered (occurredAt DESC, id DESC) —
 * the same cursor contract as the Firestore (garageId [, kind], occurredAt,
 * __name__) query. D1 filters `kind` in SQL directly; the Firestore route's
 * missing-composite-index fallback has no D1 equivalent (no index waits).
 */
export async function listLedgerByGaragePage(
  db: D1Db,
  garageId: string,
  kind: string | null,
  pageSize: number,
  cursor: { occurredAt: string; id: string } | null
): Promise<LedgerByGaragePage> {
  const params: unknown[] = [garageId];
  let where = 'WHERE garageId = ?';
  if (kind) {
    where += ' AND kind = ?';
    params.push(kind);
  }
  if (cursor) {
    where += ' AND ((occurredAt < ?) OR (occurredAt = ? AND id < ?))';
    params.push(cursor.occurredAt, cursor.occurredAt, cursor.id);
  }
  params.push(pageSize + 1);
  const result = await db
    .prepare(`SELECT * FROM credit_ledger ${where} ORDER BY occurredAt DESC, id DESC LIMIT ?`)
    .bind(...params)
    .all();
  const rows = result.results || [];
  const hasMore = rows.length > pageSize;
  const pageRows = hasMore ? rows.slice(0, pageSize) : rows;
  return {
    docs: pageRows.map((row) => ({ id: String(row.id), ...rowToDoc(row, CREDIT_LEDGER_DOC_SPEC) })),
    hasMore
  };
}
