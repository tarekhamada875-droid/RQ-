/**
 * Device session routes — list the caller's devices and revoke one device
 * by its hashed session key.
 *
 * Firebase erasure PR 2 batch 9 (2026-12-08): the Firestore fallback
 * branches were deleted. D1 is the only backend.
 */
import type { WorkerApp } from '../cloudflareWorker';
import { deactivateDeviceSessionD1, listDeviceSessionsD1 } from '../db/writePort/sessionWrites';
import { getSession } from '../db/repos/sessions';
import {
  requireWorkerAuth,
  workerSessionDefinition,
  toSessionSummary,
  hashSessionId,
} from '../sessionInfrastructure';

function d1RecordToSummaryData(row: { isActive: boolean; createdAt: number | null; lastActive: number | null }): Record<string, unknown> {
  return {
    isActive: row.isActive,
    ...(row.createdAt ? { createdAt: new Date(row.createdAt) } : {}),
    ...(row.lastActive ? { lastActive: new Date(row.lastActive) } : {})
  };
}

export function registerDeviceSessionRoutes(workerApp: WorkerApp): void {
  workerApp.get('/api/auth/sessions', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const user = c.get('user');
      const sessionId = (c.req.header('x-session-id') || '').trim();
      const definition = workerSessionDefinition(user?.role);
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!user?.uid || !sessionId || !definition || !d1) return c.json({ success: false, error: 'SESSION_MANAGEMENT_REQUIRES_USER_SESSION' }, 403);
      const callerRow = await getSession(d1, user.role, user.uid, sessionId);
      if (!callerRow || callerRow.isActive !== true || callerRow.sessionId !== sessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
      const callerData = d1RecordToSummaryData(callerRow);
      const devices = await listDeviceSessionsD1(d1, user.role, user.uid);
      const currentSessionId = sessionId;
      const sessions = devices.map((entry: any) => toSessionSummary(entry.sessionId, d1RecordToSummaryData(entry), currentSessionId));
      if (sessions.length === 0) sessions.push(toSessionSummary(sessionId, callerData, currentSessionId));
      return c.json({ success: true, sessions });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error listing sessions:', error);
      return c.json({ success: false, error: 'SESSION_LIST_FAILED' }, 500);
    }
  });

  workerApp.delete('/api/auth/sessions/:sessionKey', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const user = c.get('user');
      const callerSessionId = (c.req.header('x-session-id') || '').trim();
      const sessionKey = (c.req.param('sessionKey') || '').trim();
      const definition = workerSessionDefinition(user?.role);
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!user?.uid || !callerSessionId || !definition || !/^[a-f0-9]{64}$/.test(sessionKey) || !d1) return c.json({ success: false, error: 'INVALID_SESSION_KEY' }, 400);
      const callerRow = await getSession(d1, user.role, user.uid, callerSessionId);
      if (!callerRow || callerRow.isActive !== true || callerRow.sessionId !== callerSessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
      const devices = await listDeviceSessionsD1(d1, user.role, user.uid);
      const target = devices.find((entry: any) => hashSessionId(entry.sessionId) === sessionKey);
      if (!target) return c.json({ success: false, error: 'SESSION_NOT_FOUND' }, 404);
      const targetId = target.sessionId;
      await deactivateDeviceSessionD1(d1, user.role, user.uid, targetId, Date.now());
      return c.json({ success: true, revokedSession: sessionKey, wasCurrent: targetId === callerSessionId });
    } catch (error: unknown) {
      console.error('[Worker Auth] Error revoking session:', error);
      return c.json({ success: false, error: 'SESSION_REVOKE_FAILED' }, 500);
    }
  });
}
