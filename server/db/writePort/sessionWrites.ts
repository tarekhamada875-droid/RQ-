/**
 * Session write port — D1 access for the Worker session lifecycle
 * (Phase 3 PR 7). Mirrors the previous session semantics exactly:
 *
 *   - The device row in `sessions` (PK role+uid+sessionId) is THE
 *     authentication record (device-doc authority, 2026-11-13 incident).
 *   - `session_index` (PK = sha256(`${uid}:${sessionId}`)) is the resolution
 *     map the auth middleware reads on cache miss.
 *   - Login claims nothing and evicts nobody (C2, owner decision
 *     2026-11-29): the entity row is never written by session code.
 *   - The entity row must exist and be eligible for authentication — a deleted,
 *     pending, rejected, or deletion-in-progress garage revokes every session under it.
 *
 * D1 NULL column = absent field. Timestamps are epoch ms.
 */
import { runStmt, type D1Db } from '../repos/rows';
import {
  deactivateExpiredSessions,
  deleteExpiredSessionIndex,
  getSession,
  getSessionIndex,
  listSessionsForUid,
  upsertSession,
  upsertSessionIndex,
  type SessionRecord,
} from '../repos/sessions';
import { hashSessionId } from '../../auth/sessionMarkers';
import { canAuthenticateGarageAccount } from '../../domain/authorization';
import type { WorkerUser } from '../../cloudflareWorker';
import { CleanupDeleteBudget } from './cleanupBudget';
import { sessionIdleExpiryMsForRole } from '../../../shared/domain/sessionPolicy';

/**
 * Single source of truth for the role → collections mapping, imported by the
 * Worker session modules instead of restating it.
 */
export const WORKER_SESSION_DEFINITIONS: Record<string, { sessions: string; entity: string }> = {
  admin: { sessions: 'admin_sessions', entity: 'admin_settings' },
  delegate: { sessions: 'delegate_sessions', entity: 'delegates' },
  garage: { sessions: 'garage_sessions', entity: 'garages' }
};

const SESSION_ENTITY_TABLES = new Set(['admin_settings', 'delegates', 'garages']);

export function sessionIndexId(uid: string, sessionId: string): string {
  return hashSessionId(`${uid}:${sessionId}`);
}

/**
 * Mirror of the login two-write session claim: device row (the
 * authentication record) + session_index row (the resolution map).
 */
export async function claimWorkerSessionD1(db: D1Db, session: {
  uid: string;
  role: string;
  entityId: string;
  garageId?: string | null;
  displayName?: string | null;
  sessionId: string;
  isActive?: boolean;
  lastActive?: number | null;
  createdAt?: number | null;
  sessionTokenExpiresAt?: number | null;
}): Promise<void> {
  const definition = WORKER_SESSION_DEFINITIONS[session.role];
  if (!definition) return;
  const now = Date.now();
  await upsertSession(db, {
    role: session.role,
    uid: session.uid,
    sessionId: session.sessionId,
    entityId: session.entityId,
    garageId: session.garageId ?? null,
    displayName: session.displayName ?? null,
    isActive: session.isActive ?? true,
    lastActive: session.lastActive ?? now,
    sessionTokenExpiresAt: session.sessionTokenExpiresAt ?? null,
    createdAt: session.createdAt ?? now,
    updatedAt: now
  });
  await upsertSessionIndex(db, {
    id: sessionIndexId(session.uid, session.sessionId),
    uid: session.uid,
    sessionHash: hashSessionId(session.sessionId),
    role: session.role,
    entityCollection: definition.entity,
    entityId: session.entityId || '',
    garageId: session.garageId || null,
    displayName: session.displayName ?? null,
    isActive: session.isActive ?? true,
    lastActive: session.lastActive ?? now,
    updatedAt: now
  });
}

/**
 * Mirror of fs updateSessionIndex: merge the given fields plus an
 * updatedAt stamp. Only provided fields are written (a deactivation must
 * NOT clear lastActive — the nightly index cleanup keys on it).
 */
export async function updateWorkerSessionIndexD1(
  db: D1Db,
  uid: string,
  sessionId: string,
  updates: { isActive?: boolean; lastActive?: number | null; updatedAt?: number | null } = {}
): Promise<void> {
  const sets: string[] = [];
  const params: unknown[] = [];
  if (updates.isActive !== undefined) {
    sets.push('isActive = ?');
    params.push(updates.isActive ? 1 : 0);
  }
  if (updates.lastActive !== undefined) {
    sets.push('lastActive = ?');
    params.push(updates.lastActive);
  }
  sets.push('updatedAt = ?');
  params.push(updates.updatedAt ?? Date.now());
  params.push(sessionIndexId(uid, sessionId));
  await runStmt(db, `UPDATE session_index SET ${sets.join(', ')} WHERE id = ?`, ...params);
}

/**
 * Device-row-only deactivation (DELETE /api/auth/sessions/:key — C2-b: the
 * kick touches the device record only). Pass no lastActive to keep the
 * stored one (session expiry keeps the stale timestamp).
 */
export async function deactivateDeviceSessionD1(
  db: D1Db,
  role: string,
  uid: string,
  sessionId: string,
  lastActive?: number
): Promise<void> {
  if (lastActive === undefined) {
    await runStmt(
      db,
      'UPDATE sessions SET isActive = 0, updatedAt = ? WHERE role = ? AND uid = ? AND sessionId = ?',
      Date.now(), role, uid, sessionId
    );
  } else {
    await runStmt(
      db,
      'UPDATE sessions SET isActive = 0, lastActive = ?, updatedAt = ? WHERE role = ? AND uid = ? AND sessionId = ?',
      lastActive, Date.now(), role, uid, sessionId
    );
  }
}

/**
 * Device row + index deactivation (release-session / release-admin-session /
 * expiry / account-gone paths).
 */
export async function revokeWorkerSessionD1(
  db: D1Db,
  role: string,
  uid: string,
  sessionId: string,
  lastActive?: number
): Promise<void> {
  await deactivateDeviceSessionD1(db, role, uid, sessionId, lastActive);
  await updateWorkerSessionIndexD1(db, uid, sessionId, { isActive: false });
}

/**
 * Heartbeat touch (validate-or-refresh): device row {lastActive, isActive}
 * + index {isActive: true, lastActive}.
 *
 * The `isActive = 1` guard in the WHERE clause makes touching a revoked
 * session a full no-op (0 changes): a heartbeat that races a revoke cannot
 * resurrect the device row, and the index update is skipped because
 * `changes === 0`. Mirrors `touchSession`'s documented contract.
 */
export async function touchWorkerSessionD1(
  db: D1Db,
  role: string,
  uid: string,
  sessionId: string,
  lastActive = Date.now()
): Promise<void> {
  const changes = await runStmt(
    db,
    'UPDATE sessions SET lastActive = ?, updatedAt = ? WHERE role = ? AND uid = ? AND sessionId = ? AND isActive = 1',
    lastActive, lastActive, role, uid, sessionId
  );
  if (changes > 0) {
    await updateWorkerSessionIndexD1(db, uid, sessionId, { isActive: true, lastActive });
  }
}

/** Device-session list for one uid+role (the caller's own devices). */
export async function listDeviceSessionsD1(db: D1Db, role: string, uid: string): Promise<SessionRecord[]> {
  const rows = await listSessionsForUid(db, uid);
  return rows.filter((row) => row.role === role);
}

/** Entity existence plus garage authentication eligibility. */
export async function sessionEntityExistsD1(db: D1Db, entityCollection: string, entityId: string): Promise<boolean> {
  if (!SESSION_ENTITY_TABLES.has(entityCollection) || !entityId) return false;
  if (entityCollection === 'garages') {
    const row = await db.prepare('SELECT status, isDeleting, isLocked, isSuspended FROM garages WHERE id = ?').bind(entityId).first();
    return canAuthenticateGarageAccount(row);
  }
  const row = await db.prepare(`SELECT id FROM ${entityCollection} WHERE id = ?`).bind(entityId).first();
  return Boolean(row);
}

/**
 * Fleet-wide invalidate-all (admin): flip every active session row and
 * every active index row. Returns the number of deactivated sessions.
 */
export async function invalidateAllSessionsD1(db: D1Db, now = Date.now()): Promise<number> {
  const invalidated = await runStmt(
    db,
    'UPDATE sessions SET isActive = 0, lastActive = ?, updatedAt = ? WHERE isActive = 1',
    now, now
  );
  await runStmt(db, 'UPDATE session_index SET isActive = 0, updatedAt = ? WHERE isActive = 1', now);
  return invalidated;
}

/**
 * Nightly cron sweep (D1 backend): flip non-garage sessions idle past the
 * window to inactive, deactivate their index rows, then drain deactivated
 * index rows past retention. Garage sessions are preserved for offline use.
 */
export async function sweepExpiredSessionsD1(
  db: D1Db,
  idleExpiryMs: number,
  now = Date.now(),
  budget?: CleanupDeleteBudget
): Promise<{ deactivated: number; deactivatedIndex: number; deletedIndex: number }> {
  const activeBudget = budget ?? new CleanupDeleteBudget();
  const deactivated = await deactivateExpiredSessions(db, idleExpiryMs, now, { preserveGarage: true });
  const deactivatedIndex = await runStmt(
    db,
    'UPDATE session_index SET isActive = 0, updatedAt = ? WHERE isActive = 1 AND lastActive IS NOT NULL AND lastActive <= ? AND (role IS NULL OR role != \'garage\')',
    now, now - idleExpiryMs
  );
  const deletedIndex = await deleteExpiredSessionIndex(db, now, activeBudget.currentLimit());
  activeBudget.consume(deletedIndex);
  return { deactivated, deactivatedIndex, deletedIndex };
}

/**
 * Guarantee the admin_settings/auth_pin row exists. The admin PIN itself
 * lives in private_pins (entityType='admin_settings', entityId='auth_pin');
 * this row is the existence marker the auth middleware joins against.
 */
export async function clearAdminSettingsPinD1(db: D1Db, now = Date.now()): Promise<void> {
  await db.prepare(
    `INSERT INTO admin_settings (id, updatedAt) VALUES ('auth_pin', ?)
     ON CONFLICT (id) DO NOTHING`
  ).bind(now).run();
}

export type WorkerSessionResolution =
  | { user: WorkerUser; error?: never }
  | { user?: never; error: 'SESSION_REVOKED' | 'SESSION_EXPIRED' };

/**
 * D1 counterpart of resolveWorkerSessionUser — same indexed path
 * (session_index → device row → entity existence) with the same legacy
 * fallback walk over the role definitions. The device row is the
 * authentication record; the entity row only gates on existence.
 */
export async function resolveWorkerSessionUserD1(
  db: D1Db,
  uid: string,
  sessionId: string,
  expectedRole: string | undefined,
  idleExpiryMs: number
): Promise<WorkerSessionResolution> {
  if (!uid || !sessionId) return { error: 'SESSION_REVOKED' };

  const indexRow = await getSessionIndex(db, sessionIndexId(uid, sessionId));
  if (indexRow) {
    const indexedRole = typeof indexRow.role === 'string' ? indexRow.role : '';
    const indexedDefinition = WORKER_SESSION_DEFINITIONS[indexedRole];
    const roleMatches = !expectedRole || expectedRole === indexedRole;
    const indexMatches = indexRow.uid === uid
      && indexRow.sessionHash === hashSessionId(sessionId)
      && indexRow.isActive === true
      && roleMatches
      && Boolean(indexedDefinition)
      && indexRow.entityCollection === indexedDefinition?.entity
      && typeof indexRow.entityId === 'string'
      && indexRow.entityId.length > 0;

    if (indexMatches) {
      const entityId = indexedRole === 'admin' ? 'auth_pin' : indexRow.entityId;
      const [deviceRow, entityExists] = await Promise.all([
        getSession(db, indexedRole, uid, sessionId),
        sessionEntityExistsD1(db, indexedDefinition!.entity, entityId!)
      ]);
      if (deviceRow) {
        const sessionRoleMatches = deviceRow.role ? deviceRow.role === indexedRole : true;
        if (deviceRow.uid === uid && deviceRow.isActive === true && deviceRow.sessionId === sessionId && sessionRoleMatches) {
          const lastActive = deviceRow.lastActive ?? indexRow.lastActive ?? 0;
          const roleIdleExpiryMs = sessionIdleExpiryMsForRole(indexedRole, idleExpiryMs);
          if (!lastActive || (roleIdleExpiryMs !== null && Date.now() - lastActive > roleIdleExpiryMs)) {
            console.info('[Worker Auth] session resolution', { path: 'indexed', outcome: 'expired', role: indexedRole });
            return { error: 'SESSION_EXPIRED' };
          }

          if (entityExists) {
            const garageId = deviceRow.garageId || indexRow.garageId || (indexedRole === 'garage' ? entityId : null);
            const displayName = deviceRow.displayName || indexRow.displayName || '';
            console.info('[Worker Auth] session resolution', { path: 'indexed', outcome: 'hit', role: indexedRole });
            return {
              user: {
                uid,
                role: indexedRole,
                garageId: garageId || undefined,
                entityId: entityId!,
                displayName: displayName || undefined
              }
            };
          }
        }
      }
    }
  }

  console.info('[Worker Auth] session resolution', { path: 'legacy', outcome: 'fallback', expectedRole: expectedRole || 'any' });

  const roleEntries = expectedRole && WORKER_SESSION_DEFINITIONS[expectedRole]
    ? [expectedRole]
    : Object.keys(WORKER_SESSION_DEFINITIONS);

  for (const role of roleEntries) {
    const deviceRow = await getSession(db, role, uid, sessionId);
    if (!deviceRow) continue;
    if (deviceRow.uid !== uid || deviceRow.isActive !== true || deviceRow.sessionId !== sessionId || (deviceRow.role && deviceRow.role !== role)) continue;

    const lastActive = deviceRow.lastActive ?? 0;
    const roleIdleExpiryMs = sessionIdleExpiryMsForRole(role, idleExpiryMs);
    if (!lastActive || (roleIdleExpiryMs !== null && Date.now() - lastActive > roleIdleExpiryMs)) {
      return { error: 'SESSION_EXPIRED' };
    }

    const entityId = role === 'admin' ? 'auth_pin' : deviceRow.entityId || '';
    if (!entityId) continue;
    if (!(await sessionEntityExistsD1(db, WORKER_SESSION_DEFINITIONS[role]!.entity, entityId))) continue;

    const garageId = deviceRow.garageId || (role === 'garage' ? entityId : null);
    const displayName = deviceRow.displayName || '';
    return {
      user: {
        uid,
        role,
        garageId: garageId || undefined,
        entityId,
        displayName: displayName || undefined
      }
    };
  }

  return { error: 'SESSION_REVOKED' };
}
