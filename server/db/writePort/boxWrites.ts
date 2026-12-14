/**
 * Chip-box write doors — the bank's counter for cutting and settling the
 * offline money boxes (local-first Phase 2, owner-approved plan).
 *
 * Owner rules encoded here:
 *   - CUT takes the ENTIRE wallet balance (box as big as the credit) while
 *     online, in ONE atomic D1 batch (debit + box insert + idempotency
 *     result). The non-negative trigger aborts the batch on any race, so
 *     the server's balance is never wrong — the money leaves the wallet at
 *     cut time, not at spend time.
 *   - ONE active box per garage, ever — the partial UNIQUE index in
 *     migration 0008 backs the door check. A re-cut with an active box and
 *     an empty wallet returns the existing box (safe retry); a re-cut with
 *     money back in the wallet demands a settle first.
 *   - SETTLE verifies the box's HMAC signature, validates the burned list
 *     against the signed chip total, and refunds the unused chips in the
 *     same atomic batch that retires the box. Replay-safe via the shared
 *     INSERT-ON-CONFLICT idempotency machinery.
 *   - No expiry, no rescue: a box lives until it settles; a lost phone's
 *     box is the garage's lost cash.
 */

import { firstRow, type D1Db, type D1PreparedStatement, type Row } from '../repos/rows';
import { getGarageDoc, debitCreditsStmt } from '../repos/garages';
import {
  claimIdempotencyRecord,
  saveIdempotencyResultStmt,
  deleteStaleIdempotencyClaim,
  idempotencyRecordId
} from '../repos/idempotency';
import { mintChipBoxToken, verifyChipBoxToken, validateChipCount, type ChipBoxPayload } from '../../boxSignature';

const CUT_ENDPOINT = '/api/garages/box/cut';
const SETTLE_ENDPOINT = '/api/garages/box/settle';
const MAX_BURNED_ENTRIES = 100_000;

export interface ChipBoxDoorActor {
  garageId: string;
  actorUid: string;
  deviceId: string;
  idempotencyKey?: string | null;
  requestFingerprint?: string | null;
  now?: number;
}

export type ChipBoxOutcome =
  | { status: 'duplicate'; cachedResult: unknown }
  | { status: 'reuse-error' }
  | { status: 'rejected'; error: string }
  | { status: 'cut'; resultData: Row }
  | { status: 'settled'; resultData: Row };

interface ChipBoxRunOptions {
  skipSideEffects?: boolean;
}

function createBoxId(garageId: string, deviceId: string, now: number): string {
  const random = crypto.randomUUID().replace(/-/g, '').slice(0, 12);
  return `box_${garageId}_${deviceId}_${now.toString(36)}_${random}`.slice(0, 200);
}

function normalizeBurnedList(raw: unknown): { seqs: number[]; plates: Record<number, string> } | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_BURNED_ENTRIES) return null;
  const seen = new Set<number>();
  const seqs: number[] = [];
  const plates: Record<number, string> = {};
  for (const entry of raw) {
    if (typeof entry === 'number') {
      if (!Number.isInteger(entry) || seen.has(entry)) return null;
      seen.add(entry);
      seqs.push(entry);
      continue;
    }
    if (entry && typeof entry === 'object') {
      const seq = Number((entry as Row).seq);
      if (!Number.isInteger(seq) || seen.has(seq)) return null;
      const plate = (entry as Row).plateRaw;
      if (plate !== undefined && typeof plate !== 'string') return null;
      seen.add(seq);
      seqs.push(seq);
      if (typeof plate === 'string' && plate) plates[seq] = plate.slice(0, 64);
      continue;
    }
    return null;
  }
  return { seqs, plates };
}

async function claimBoxIntent(
  db: D1Db,
  args: ChipBoxDoorActor,
  endpoint: string,
  now: number
): Promise<{ claimId: string | null; outcome: ChipBoxOutcome | null }> {
  if (!args.idempotencyKey) return { claimId: null, outcome: null };
  const claim = await claimIdempotencyRecord(db, {
    idempotencyKey: args.idempotencyKey,
    endpoint,
    actorUid: args.actorUid || null,
    requestFingerprint: args.requestFingerprint ?? null
  }, now);
  if (claim.status === 'duplicate') {
    if (claim.cachedResult === null || claim.cachedResult === undefined) {
      // Stale claim: the attempt died before its result was saved. The
      // cut/settle batch below re-runs once under a fresh claim.
      await deleteStaleIdempotencyClaim(
        db,
        idempotencyRecordId(args.idempotencyKey, endpoint, args.actorUid || undefined)
      );
      const retry = await claimIdempotencyRecord(db, {
        idempotencyKey: args.idempotencyKey,
        endpoint,
        actorUid: args.actorUid || null,
        requestFingerprint: args.requestFingerprint ?? null
      }, now);
      if (retry.status === 'duplicate') return { claimId: null, outcome: { status: 'rejected', error: 'BOX_CLAIM_CONFLICT' } };
      if (retry.status === 'reuse-error') return { claimId: null, outcome: { status: 'reuse-error' } };
      return { claimId: retry.id, outcome: null };
    }
    return { claimId: null, outcome: { status: 'duplicate', cachedResult: claim.cachedResult } };
  }
  if (claim.status === 'reuse-error') return { claimId: null, outcome: { status: 'reuse-error' } };
  return { claimId: claim.id, outcome: null };
}

/**
 * POST /api/garages/box/cut — turns the garage's ENTIRE wallet balance into
 * one signed box for the calling device. Wallet goes to 0; the phone holds
 * the money from here on.
 */
export async function cutChipBoxDoor(
  db: D1Db,
  args: ChipBoxDoorActor,
  secret: string,
  opts: ChipBoxRunOptions = {}
): Promise<ChipBoxOutcome> {
  const now = args.now ?? Date.now();
  const { claimId, outcome: claimOutcome } = await claimBoxIntent(db, args, CUT_ENDPOINT, now);
  if (claimOutcome) return claimOutcome;

  const garageDoc = await getGarageDoc(db, args.garageId);
  if (!garageDoc) return { status: 'rejected', error: 'GARAGE_NOT_FOUND' };
  if (garageDoc.isDeleting) return { status: 'rejected', error: 'GARAGE_DELETION_IN_PROGRESS' };

  const existing = await firstRow(
    db,
    `SELECT id, chipsTotal, chipsBurned, issuedAt, deviceId FROM chip_boxes WHERE garageId = ? AND status = 'active'`,
    args.garageId
  );
  if (existing && !opts.skipSideEffects) {
    const walletNow = Number(garageDoc.credits ?? 0);
    if (walletNow > 0) return { status: 'rejected', error: 'SETTLE_REQUIRED' };
    // Safe re-cut: the active box IS the wallet now — hand it back unchanged.
    const payload: ChipBoxPayload = {
      boxId: String(existing.id),
      garageId: args.garageId,
      deviceId: String(existing.deviceId),
      chips: Number(existing.chipsTotal),
      issuedAt: Number(existing.issuedAt)
    };
    const token = await mintChipBoxToken(payload, secret);
    return {
      status: 'cut',
      resultData: {
        boxId: payload.boxId,
        token,
        chips: payload.chips,
        chipsBurned: Number(existing.chipsBurned),
        deviceId: payload.deviceId,
        credits: 0,
        existing: true
      }
    };
  }

  const wallet = Number(garageDoc.credits ?? 0);
  const chips = validateChipCount(wallet);
  if (chips === null) {
    return { status: 'rejected', error: wallet <= 0 ? 'NO_CREDITS_TO_CUT' : 'INVALID_CHIP_COUNT' };
  }

  const boxId = createBoxId(args.garageId, args.deviceId, now);
  const payload: ChipBoxPayload = {
    boxId,
    garageId: args.garageId,
    deviceId: args.deviceId,
    chips,
    issuedAt: now
  };
  const token = await mintChipBoxToken(payload, secret);

  const resultData: Row = {
    boxId,
    token,
    chips,
    deviceId: args.deviceId,
    credits: 0,
    existing: false
  };

  const statements: D1PreparedStatement[] = [
    debitCreditsStmt(db, args.garageId, chips, now),
    db.prepare(
      `INSERT INTO chip_boxes (id, garageId, deviceId, chipsTotal, chipsBurned, status, signature, issuedAt)
       VALUES (?, ?, ?, ?, 0, 'active', ?, ?)`
    ).bind(boxId, args.garageId, args.deviceId, chips, token, now)
  ];
  if (claimId) statements.push(saveIdempotencyResultStmt(db, claimId, resultData));

  try {
    await db.batch(statements);
  } catch (error) {
    if (error instanceof Error && error.message.includes('D1_GUARD_INSUFFICIENT_CREDITS')) {
      return { status: 'rejected', error: 'INSUFFICIENT_CREDITS' };
    }
    throw error;
  }
  return { status: 'cut', resultData };
}

/**
 * POST /api/garages/box/settle — the phone hands back its box: the burned
 * list is validated against the signed total, the box retires, and the
 * unused chips return to the wallet in the same atomic batch. Replay-safe.
 */
export async function settleChipBoxDoor(
  db: D1Db,
  args: ChipBoxDoorActor & { boxId: string; token: string; burned: unknown },
  secret: string
): Promise<ChipBoxOutcome> {
  const now = args.now ?? Date.now();
  const { claimId, outcome: claimOutcome } = await claimBoxIntent(db, args, SETTLE_ENDPOINT, now);
  if (claimOutcome) return claimOutcome;

  const boxRow = await firstRow(db, 'SELECT * FROM chip_boxes WHERE id = ?', args.boxId);
  if (!boxRow || String(boxRow.garageId) !== args.garageId) {
    return { status: 'rejected', error: 'BOX_NOT_FOUND' };
  }
  if (String(boxRow.status) === 'settled') {
    const resultData: Row = {
      boxId: args.boxId,
      settled: true,
      alreadySettled: true,
      chipsBurned: Number(boxRow.chipsBurned),
      creditsReturned: 0
    };
    if (claimId) await saveIdempotencyResultStmt(db, claimId, resultData).run();
    return { status: 'settled', resultData };
  }

  const payload: ChipBoxPayload = {
    boxId: String(boxRow.id),
    garageId: String(boxRow.garageId),
    deviceId: String(boxRow.deviceId),
    chips: Number(boxRow.chipsTotal),
    issuedAt: Number(boxRow.issuedAt)
  };
  const signatureValid = await verifyChipBoxToken(args.token, payload, secret);
  if (!signatureValid) return { status: 'rejected', error: 'BOX_SIGNATURE_INVALID' };

  const burned = normalizeBurnedList(args.burned);
  if (!burned) return { status: 'rejected', error: 'BURN_LIST_INVALID' };
  if (burned.seqs.some((seq) => seq < 1 || seq > payload.chips)) {
    return { status: 'rejected', error: 'BURN_LIST_INVALID' };
  }
  const chipsBurned = burned.seqs.length;

  const resultData: Row = {
    boxId: args.boxId,
    settled: true,
    alreadySettled: false,
    chipsBurned,
    chipsReturned: payload.chips - chipsBurned
  };

  const statements: D1PreparedStatement[] = [
    db.prepare(
      `UPDATE chip_boxes SET status = 'settled', chipsBurned = ?, burnListJson = ?, settledAt = ? WHERE id = ? AND status = 'active'`
    ).bind(chipsBurned, JSON.stringify({ seqs: burned.seqs, plates: burned.plates }), now, args.boxId),
    db.prepare('UPDATE garages SET credits = credits + ?, updatedAt = ? WHERE id = ?')
      .bind(payload.chips - chipsBurned, now, args.garageId)
  ];
  if (claimId) statements.push(saveIdempotencyResultStmt(db, claimId, resultData));

  await db.batch(statements);
  return { status: 'settled', resultData };
}
