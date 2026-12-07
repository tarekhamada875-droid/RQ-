/**
 * D1 read port — the per-garage credit-ledger door (Phase 3 PR 6).
 * Field mapping mirrors the Firestore route exactly: the garage-role response
 * omits the admin-only fields (payment/actor/reason/idempotency/source).
 */
import type { D1Db, Row } from '../repos/rows';
import { listLedgerByGaragePage } from '../repos/creditLedger';
import { encodeFirestorePageCursor } from '../../firestorePagination';

export interface CreditLedgerPayload {
  entries: Row[];
  hasMore: boolean;
  nextCursor: string | null;
}

export async function creditLedgerDoor(
  db: D1Db,
  garageId: string,
  kind: string | null,
  pageSize: number,
  cursor: { occurredAt: string; id: string } | null,
  scope: string,
  isAdmin: boolean
): Promise<CreditLedgerPayload> {
  const page = await listLedgerByGaragePage(db, garageId, kind, pageSize, cursor);
  const entries = page.docs.map((row) => {
    const common = {
      id: row.id,
      entryId: row.entryId,
      garageId: row.garageId,
      kind: row.kind,
      amount: row.amount,
      balanceBefore: row.balanceBefore,
      balanceAfter: row.balanceAfter,
      occurredAt: row.occurredAt
    };
    return isAdmin
      ? { ...common, paymentAmountEgp: row.paymentAmountEgp, actorUid: row.actorUid, actorRole: row.actorRole, reason: row.reason, idempotencyKey: row.idempotencyKey, source: row.source }
      : common;
  });
  let nextCursor: string | null = null;
  if (page.hasMore && page.docs.length > 0) {
    const last = page.docs[page.docs.length - 1];
    nextCursor = encodeFirestorePageCursor(scope, last.occurredAt, last.id);
  }
  return { entries, hasMore: page.hasMore, nextCursor };
}
