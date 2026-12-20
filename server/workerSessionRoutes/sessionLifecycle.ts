/**
 * Session lifecycle routes — validate-or-refresh, release (self/admin),
 * and the fleet-wide invalidate-all sweep.
 *
 * Firebase erasure PR 2 batch 9 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import type { WorkerApp } from '../cloudflareWorker';
import {
  invalidateAllSessionsD1,
  listDeviceSessionsD1,
  revokeWorkerSessionD1,
  sessionEntityExistsD1,
  touchWorkerSessionD1,
} from '../db/writePort/sessionWrites';
import { getSession } from '../db/repos/sessions';
import {
  requireWorkerAuth,
  workerSessionDefinition,
  isValidSessionId,
  canInvalidateAllSessions,
  SESSION_IDLE_EXPIRY_MS,
} from '../sessionInfrastructure';


export function registerSessionLifecycleRoutes(workerApp: WorkerApp): void {
  workerApp.post('/api/auth/validate-or-refresh-session', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined, { skipRoleResolution: true });
    if (authResult instanceof Response) return authResult;
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const { uid, sessionId, role, entityId } = body;
      const effectiveUid = c.get('user')?.uid || '';
      if (!uid || !sessionId || !role) return c.json({ success: false, valid: false, error: 'INVALID_PARAMS' }, 400);
      if (!effectiveUid) return c.json({ success: false, valid: false, error: 'UNAUTHORIZED' }, 401);
      if (String(uid).trim() !== effectiveUid) return c.json({ success: false, valid: false, error: 'UID_MISMATCH' }, 401);

      const sessionDef = workerSessionDefinition(role);
      const entityColl = sessionDef?.entity || '';
      if (!sessionDef?.sessions || !entityColl) return c.json({ success: false, valid: false, error: 'INVALID_ROLE' });

      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, valid: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const deviceRow = await getSession(d1, role, effectiveUid, sessionId);
      if (!deviceRow) return c.json({ success: false, valid: false, error: 'SESSION_NOT_FOUND' });
      const sessionData: Record<string, any> = {
        isActive: deviceRow.isActive,
        sessionId: deviceRow.sessionId,
        role: deviceRow.role,
        entityId: deviceRow.entityId,
        lastActive: deviceRow.lastActive
      };
      if (!sessionData.isActive || sessionData.sessionId !== sessionId) return c.json({ success: false, valid: false, error: 'SESSION_INVALID' });
      if (sessionData.role && sessionData.role !== role) return c.json({ success: false, valid: false, error: 'INVALID_ROLE' });

      const lastActive = typeof sessionData.lastActive === 'number'
        ? sessionData.lastActive
        : new Date(sessionData.lastActive || 0).getTime();
      if (!lastActive || Date.now() - lastActive > SESSION_IDLE_EXPIRY_MS) {
        await revokeWorkerSessionD1(d1, role, effectiveUid, sessionId);
        return c.json({ success: false, valid: false, error: 'SESSION_EXPIRED' });
      }

      const targetEntityId = role === 'admin' ? 'auth_pin' : sessionData.entityId || entityId;
      if (targetEntityId) {
        const entityExists = await sessionEntityExistsD1(d1, entityColl, targetEntityId);
        if (!entityExists) {
          await revokeWorkerSessionD1(d1, role, effectiveUid, sessionId);
          return c.json({ success: false, valid: false, error: 'SESSION_REVOKED' });
        }
      }
      await touchWorkerSessionD1(d1, role, effectiveUid, sessionId, Date.now());
      return c.json({ success: true, valid: true });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error validating session:', error);
      return c.json({ success: false, valid: false, error: 'SERVER_ERROR' }, 500);
    }
  });

  workerApp.post('/api/auth/release-session', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const verifiedUid = c.get('user')?.uid || '';
      const targetUid = typeof body.uid === 'string' ? body.uid.trim() : '';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      const role = typeof body.role === 'string' ? body.role.trim() : '';
      if (!verifiedUid || !targetUid || !sessionId || !role) return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
      if (!isValidSessionId(sessionId)) return c.json({ success: false, error: 'INVALID_SESSION_ID' }, 400);

      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      let authorized = verifiedUid === targetUid;
      if (!authorized) {
        const adminRows = await listDeviceSessionsD1(d1, 'admin', verifiedUid);
        authorized = adminRows.some((row) => row.isActive === true);
      }
      if (!authorized) return c.json({ success: false, error: 'FORBIDDEN: Unauthorized session release' }, 403);

      const definition = workerSessionDefinition(role);
      if (!definition) return c.json({ success: false, error: 'INVALID_ROLE' }, 400);

      await revokeWorkerSessionD1(d1, role, targetUid, sessionId, Date.now());
      return c.json({ success: true });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error releasing session:', error);
      return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
    }
  });

  workerApp.post('/api/auth/release-admin-session', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const body = await c.req.json().catch(() => ({} as Record<string, any>));
      const verifiedUid = c.get('user')?.uid || '';
      const targetUid = typeof body.uid === 'string' ? body.uid.trim() : '';
      const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
      if (!verifiedUid || !targetUid || !sessionId) return c.json({ success: false, error: 'MISSING_PARAMETERS' }, 400);
      if (!isValidSessionId(sessionId)) return c.json({ success: false, error: 'INVALID_SESSION_ID' }, 400);
      if (verifiedUid !== targetUid || c.get('user')?.role !== 'admin') return c.json({ success: false, error: 'FORBIDDEN' }, 403);
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      await revokeWorkerSessionD1(d1, 'admin', targetUid, sessionId, Date.now());
      return c.json({ success: true });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error releasing admin session:', error);
      return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
    }
  });

  workerApp.post('/api/auth/invalidate-all-sessions', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      if (!canInvalidateAllSessions(c.get('user'))) {
        return c.json({ success: false, error: 'FORBIDDEN: Admin role required' }, 403);
      }
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const invalidatedSessions = await invalidateAllSessionsD1(d1, Date.now());
      return c.json({ success: true, invalidatedSessions });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error invalidating all sessions:', error);
      return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
    }
  });
}
