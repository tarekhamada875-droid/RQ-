/**
 * PIN repository — D1 access for private_pins / pin_reservations /
 * retired_pins (Phase 3 PR 7). The PIN write contracts (collision,
 * retirement, grace, entity-deletion retirement) live here; the hashing
 * and domain rules live in server/pinCrypto.ts.
 *
 *   * Active-PIN collision  -> Error('PIN_ALREADY_TAKEN')
 *   * Retired-PIN collision -> Error('PIN_PREVIOUSLY_USED')  (permanent)
 *   * 5-minute typo grace on CHANGE (not on delete)
 *   * Entity deletion ALWAYS retires the PIN ("used once, never again")
 *
 * D1 has no interactive transactions, so the guarded writes are sequential
 * statements; the reservation row's PRIMARY KEY is the uniqueness guard for
 * "one entity holds this PIN right now".
 */
import { firstRow, runStmt, type D1Db, type Row } from '../repos/rows';
import { DELEGATE_DOC_SPEC, GARAGE_DOC_SPEC, rowToDoc } from '../docShape';
import { canAuthenticateGarageAccount } from '../../domain/authorization';
import {
  hashPinWithUniqueSalt,
  computeLookupHash,
  computePinFastHash,
  verifyDocMatch,
  verifyPinMatch,
} from '../../pinCrypto';

const PIN_RETIREMENT_GRACE_MS = 5 * 60 * 1000; // 5 minutes

export async function getPrivatePinRow(db: D1Db, pinDocId: string): Promise<Row | null> {
  return firstRow(db, 'SELECT * FROM private_pins WHERE id = ?', pinDocId);
}

export async function getAdminPinD1(db: D1Db): Promise<string> {
  const row = await getPrivatePinRow(db, 'auth_pin');
  return row?.pin ? String(row.pin) : '';
}

export async function getRetiredPinRow(db: D1Db, lookupHash: string): Promise<Row | null> {
  return firstRow(db, 'SELECT * FROM retired_pins WHERE id = ?', lookupHash);
}

export async function getPinReservationRow(db: D1Db, lookupHash: string): Promise<Row | null> {
  return firstRow(db, 'SELECT * FROM pin_reservations WHERE id = ?', lookupHash);
}

async function retirePin(db: D1Db, lookupHash: string, lastEntityId: string, lastEntityType: string, now: number): Promise<void> {
  if (!lookupHash) return;
  await db.prepare(
    `INSERT INTO retired_pins (id, lookupHash, lastEntityId, lastEntityType, retiredAt, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       lastEntityId = excluded.lastEntityId,
       lastEntityType = excluded.lastEntityType,
       retiredAt = excluded.retiredAt,
       updatedAt = excluded.updatedAt`
  ).bind(lookupHash, lookupHash, lastEntityId, lastEntityType, now, now).run();
}

/**
 * D1 counterpart of saveEntityPinInTransaction — assigns (or rotates) the PIN
 * for one entity. Throws the SAME error strings as the Firestore version so
 * the route error handlers stay identical.
 *
 * pinFastSecret (optional): when a server secret is provided, the fast-PIN
 * fingerprint (B1, HMAC-SHA256 keyed by the secret) is stored next to the
 * scrypt hash so /api/auth/verify-pin can skip both scrypt computations. The
 * UPDATE branch always overwrites pinFastHash — a re-set PIN must never leave
 * the PREVIOUS fingerprint behind, or the old PIN would keep logging in.
 */
export async function saveEntityPinD1(
  db: D1Db,
  collName: string,
  docId: string,
  cleanInputPin: string,
  pinFastSecret?: string | null
): Promise<void> {
  if (!cleanInputPin || !docId) return;
  const now = Date.now();
  const newScrypt = hashPinWithUniqueSalt(cleanInputPin);
  const lookupHash = computeLookupHash(cleanInputPin);
  const pinFastHash = pinFastSecret ? computePinFastHash(cleanInputPin, pinFastSecret) : null;
  const pinDocId = collName === 'admin_settings' ? 'auth_pin' : docId;

  const privateRow = await getPrivatePinRow(db, pinDocId);
  const newReservation = await getPinReservationRow(db, lookupHash);
  const retired = await getRetiredPinRow(db, lookupHash);

  // 1. Active-PIN collision — another entity currently holds this PIN.
  if (newReservation && (newReservation.entityType !== collName || newReservation.entityId !== pinDocId)) {
    throw new Error('PIN_ALREADY_TAKEN');
  }
  // 2. Retired-PIN collision — this PIN was used in the past. Permanent.
  if (retired) {
    throw new Error('PIN_PREVIOUSLY_USED');
  }

  const oldLookupHash = privateRow?.pinLookupHash ? String(privateRow.pinLookupHash) : null;
  if (oldLookupHash && oldLookupHash !== lookupHash) {
    const oldReservation = await getPinReservationRow(db, oldLookupHash);
    if (oldReservation && oldReservation.entityType === collName && oldReservation.entityId === pinDocId) {
      // 5-minute grace: a freshly-set PIN that is immediately changed again
      // (typo fix) is NOT permanently retired.
      const oldUpdatedMs = Number(oldReservation.updatedAt) || 0;
      const ageMs = oldUpdatedMs > 0 ? now - oldUpdatedMs : 0;
      if (ageMs >= PIN_RETIREMENT_GRACE_MS) {
        await retirePin(db, oldLookupHash, pinDocId, collName, now);
      }
      await runStmt(db, 'DELETE FROM pin_reservations WHERE id = ?', oldLookupHash);
    }
  }

  await db.prepare(
    `INSERT INTO pin_reservations (id, lookupHash, entityType, entityId, updatedAt)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       lookupHash = excluded.lookupHash,
       entityType = excluded.entityType,
       entityId = excluded.entityId,
       updatedAt = excluded.updatedAt`
  ).bind(lookupHash, lookupHash, collName, pinDocId, now).run();

  await db.prepare(
    `INSERT INTO private_pins (id, pin, pinLookupHash, pinFastHash, entityType, entityId, updatedAt)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET
       pin = excluded.pin,
       pinLookupHash = excluded.pinLookupHash,
       pinFastHash = excluded.pinFastHash,
       entityType = excluded.entityType,
       entityId = excluded.entityId,
       updatedAt = excluded.updatedAt`
  ).bind(pinDocId, newScrypt, lookupHash, pinFastHash, collName, pinDocId, now).run();
}

/**
 * D1 counterpart of deleteEntityPinInTransaction — ALWAYS retires the PIN
 * (no grace period on deletion), removes the reservation, deletes the
 * private pin. Idempotent: a missing private pin is a no-op.
 */
export async function deleteEntityPinD1(db: D1Db, collName: string, docId: string): Promise<void> {
  const privateRow = await getPrivatePinRow(db, docId);
  if (!privateRow) return;
  if (privateRow.entityType !== collName || privateRow.entityId !== docId) return;

  const lookupHash = typeof privateRow.pinLookupHash === 'string' ? privateRow.pinLookupHash : '';
  const now = Date.now();
  if (lookupHash) {
    await retirePin(db, lookupHash, docId, collName, now);
    const reservation = await getPinReservationRow(db, lookupHash);
    if (reservation && reservation.entityType === collName && reservation.entityId === docId) {
      await runStmt(db, 'DELETE FROM pin_reservations WHERE id = ?', lookupHash);
    }
  }
  await runStmt(db, 'DELETE FROM private_pins WHERE id = ?', docId);
}

/** D1 counterpart of queryAccountWherePin — same match semantics and cap. */
export async function queryAccountWherePinD1(
  db: D1Db,
  collName: string,
  normPin: string,
  precomputedHash?: string
): Promise<Array<{ id: string; data: Row }>> {
  const lookupHash = precomputedHash ?? computeLookupHash(normPin);
  const spec = collName === 'garages' ? GARAGE_DOC_SPEC : DELEGATE_DOC_SPEC;
  const result = await db.prepare(
    'SELECT * FROM private_pins WHERE entityType = ? AND pinLookupHash = ? LIMIT 5'
  ).bind(collName, lookupHash).all();
  const matches: Array<{ id: string; data: Row }> = [];
  const seenIds = new Set<string>();
  for (const privDoc of (result.results || []) as Row[]) {
    const entityId = privDoc.entityId ? String(privDoc.entityId) : String(privDoc.id);
    if (!verifyDocMatch(normPin, privDoc).matches || seenIds.has(entityId)) continue;
    seenIds.add(entityId);
    const entityResult = await db.prepare(`SELECT * FROM ${collName} WHERE id = ?`).bind(entityId).all();
    const entityRow = (entityResult.results || [])[0] as Row | undefined;
    if (entityRow && (collName !== 'garages' || canAuthenticateGarageAccount(entityRow))) {
      matches.push({ id: entityId, data: { id: entityId, ...rowToDoc(entityRow, spec) } });
    }
  }
  return matches;
}

/**
 * Fast-path counterpart of queryAccountWherePinD1 (B1, 2026-12-10): candidates
 * are found by the secret-keyed fingerprint column (indexed) instead of the
 * scrypt lookup hash, so no scrypt runs at all on this path. SQLite equality
 * on the indexed 256-bit HMAC IS the verification — an input that did not
 * produce this exact fingerprint cannot appear in the result set. Same return
 * shape and cap as the legacy query so the route layer stays identical.
 */
export async function queryAccountWherePinFastD1(
  db: D1Db,
  collName: string,
  fastHash: string
): Promise<Array<{ id: string; data: Row }>> {
  if (!fastHash) return [];
  const spec = collName === 'garages' ? GARAGE_DOC_SPEC : DELEGATE_DOC_SPEC;
  const result = await db.prepare(
    'SELECT * FROM private_pins WHERE entityType = ? AND pinFastHash = ? LIMIT 5'
  ).bind(collName, fastHash).all();
  const matches: Array<{ id: string; data: Row }> = [];
  const seenIds = new Set<string>();
  for (const privDoc of (result.results || []) as Row[]) {
    const entityId = privDoc.entityId ? String(privDoc.entityId) : String(privDoc.id);
    if (seenIds.has(entityId)) continue;
    seenIds.add(entityId);
    const entityResult = await db.prepare(`SELECT * FROM ${collName} WHERE id = ?`).bind(entityId).all();
    const entityRow = (entityResult.results || [])[0] as Row | undefined;
    if (entityRow && (collName !== 'garages' || canAuthenticateGarageAccount(entityRow))) {
      matches.push({ id: entityId, data: { id: entityId, ...rowToDoc(entityRow, spec) } });
    }
  }
  return matches;
}

/**
 * One-time upgrade-on-login (B1): a legacy row that just logged in through the
 * scrypt path gains its fingerprint for free — the NEXT login for this
 * account skips both scrypt computations. Keyed by the row's pinLookupHash,
 * which the legacy path already computed, so the upgrade costs no extra CPU.
 * Fingerprint rotation (new SESSION_TOKEN_SECRET) self-heals the same way.
 */
export async function setPinFastHashByLookupHashD1(
  db: D1Db,
  lookupHash: string,
  fastHash: string
): Promise<void> {
  if (!lookupHash || !fastHash) return;
  await runStmt(
    db,
    'UPDATE private_pins SET pinFastHash = ?, updatedAt = ? WHERE pinLookupHash = ?',
    fastHash,
    Date.now(),
    lookupHash
  );
}

/** D1 counterpart of checkPinAvailabilityAcrossAll — same order and shape. */
export async function checkPinAvailabilityAcrossAllD1(
  db: D1Db,
  normPin: string,
  excludeId?: string
): Promise<{
  taken: boolean;
  role?: string;
  roleKey?: 'admin' | 'delegate' | 'garage' | 'retired';
  name?: string;
  accountId?: string;
  account?: Row;
}> {
  if (!normPin) return { taken: false };

  const collectionsToCheck: Array<{
    name: string;
    roleKey: 'delegate' | 'garage';
    label: string;
  }> = [
    { name: 'delegates', roleKey: 'delegate', label: 'مندوب شحن' },
    { name: 'garages', roleKey: 'garage', label: 'صاحب جراج' }
  ];

  const lookupHash = computeLookupHash(normPin);

  const adminPinStored = await getAdminPinD1(db);
  const retiredRow = await getRetiredPinRow(db, lookupHash);
  const collectionResults = await Promise.all(
    collectionsToCheck.map((coll) => queryAccountWherePinD1(db, coll.name, normPin, lookupHash))
  );

  if (retiredRow) {
    return {
      taken: true,
      role: 'رمز مستخدم سابقاً',
      roleKey: 'retired',
      name: 'رمز مستخدم سابقاً',
      accountId: 'retired'
    };
  }

  if (adminPinStored && verifyPinMatch(normPin, adminPinStored).matches) {
    if (!excludeId || excludeId !== 'auth_pin') {
      return {
        taken: true,
        role: 'مسؤول النظام (الأدمن الرئيسي)',
        roleKey: 'admin',
        name: 'الأدمن',
        accountId: 'auth_pin'
      };
    }
  }

  for (let index = 0; index < collectionsToCheck.length; index += 1) {
    const coll = collectionsToCheck[index];
    const docs = collectionResults[index] || [];
    for (const dDoc of docs) {
      if (excludeId && dDoc.id === excludeId) continue;
      const docData = dDoc.data || {};
      return {
        taken: true,
        role: coll.label,
        roleKey: coll.roleKey,
        name: (docData.name as string) || (docData.ownerName as string) || (docData.garageName as string) || 'مستخدم آخر',
        accountId: dDoc.id,
        account: docData
      };
    }
  }

  return { taken: false };
}
