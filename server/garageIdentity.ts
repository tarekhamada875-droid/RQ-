/**
 * Garage identity uniqueness (Phase 1.3 of the owner connected-audit fix
 * plan, 2026-12-05).
 *
 * Audit finding: the Worker enforced PIN uniqueness (pinRepository) but NOT
 * garage name/phone uniqueness. The only duplicate guard was client-side,
 * against a partially-paginated garage list — so duplicates slipped through
 * (a name variant like "جراج احمد" vs "جراج أحمد", or a phone belonging to a
 * garage on a page the client never loaded).
 *
 * This module is the server-authoritative guard:
 *   - `normalizeArabicNameKey` mirrors the client's `normalizeArabicSearch`
 *     (src/utils/plates.ts) plus whitespace collapse, so Alef/Teh-Marbuta/
 *     Yeh variants of the same name collide. The server cannot import from
 *     src/, hence the mirror.
 *   - `findGarageIdentityConflict` queries garages by `nameKey` (written on
 *     every create and every name-changing update; exact raw-name match is
 *     also checked as a fallback for legacy docs written before nameKey
 *     existed) and by canonical `phone` across BOTH `garages` and
 *     `delegates` — a garage created with a delegate's phone would collide
 *     at login, since phone is the login identity for both roles.
 *
 * The runner parameter accepts either a transaction's `t.get` (race-safe:
 * Firestore retries the transaction if a conflicting doc changes under us)
 * or a plain async query runner.
 */

import { adminDb } from './firebaseAdmin';

export function normalizeArabicNameKey(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw
    .toLowerCase()
    .replace(/[\u0623\u0625\u0622\u0627\u0629\u0647\u0649\u064a]/g, (m) => {
      if (m === '\u0629' || m === '\u0647') return '\u0647';
      if (m === '\u0649' || m === '\u064a') return '\u064a';
      return '\u0627';
    })
    .replace(/\s+/g, ' ')
    .trim();
}

export type GarageIdentityConflict = {
  field: 'name' | 'phone';
  kind: 'garage' | 'delegate';
  /** Display name of the conflicting account (for logs / future UX). */
  takenBy: string;
};

type ConflictParams = {
  name?: string;
  phone?: string;
  /** The garage being updated excludes itself from the conflict scan. */
  excludeGarageId?: string;
};

export async function findGarageIdentityConflict(
  runQuery: (query: any) => Promise<any>,
  params: ConflictParams
): Promise<GarageIdentityConflict | null> {
  const { name, phone, excludeGarageId } = params;

  type PendingQuery = { field: 'name' | 'phone'; kind: 'garage' | 'delegate'; promise: Promise<any> };
  const pending: PendingQuery[] = [];

  if (name && typeof name === 'string') {
    const nameKey = normalizeArabicNameKey(name);
    if (nameKey) {
      pending.push({
        field: 'name',
        kind: 'garage',
        promise: runQuery(adminDb.collection('garages').where('nameKey', '==', nameKey).limit(5)),
      });
      // Legacy fallback: garages created before nameKey existed have no
      // normalized key, so an exact raw-name match still catches same-string
      // duplicates against them.
      const rawName = name.trim();
      if (rawName && rawName !== nameKey) {
        pending.push({
          field: 'name',
          kind: 'garage',
          promise: runQuery(adminDb.collection('garages').where('name', '==', rawName).limit(5)),
        });
      }
    }
  }

  if (phone && typeof phone === 'string') {
    pending.push({
      field: 'phone',
      kind: 'garage',
      promise: runQuery(adminDb.collection('garages').where('phone', '==', phone).limit(5)),
    });
    // Phone is the login identity for delegates too — a garage must not be
    // created with a delegate's phone.
    pending.push({
      field: 'phone',
      kind: 'delegate',
      promise: runQuery(adminDb.collection('delegates').where('phone', '==', phone).limit(5)),
    });
  }

  if (pending.length === 0) return null;

  const snapshots = await Promise.all(pending.map((p) => p.promise));

  // Deterministic order: name conflicts first, then phone; garages before
  // delegates (matches the push order above via Promise.all index order).
  for (let i = 0; i < pending.length; i++) {
    const snap = snapshots[i];
    const docs: any[] = snap?.docs || [];
    for (const doc of docs) {
      if (excludeGarageId && doc.id === excludeGarageId) continue;
      return {
        field: pending[i].field,
        kind: pending[i].kind,
        takenBy: String(doc.data?.()?.name || ''),
      };
    }
  }
  return null;
}
