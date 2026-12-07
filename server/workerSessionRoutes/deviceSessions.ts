/**
 * Device session routes — list the caller's devices and revoke one device
 * by its hashed session key. Split from workerSessionRoutes.ts (F1, pure
 * moves).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { resolveDataBackend } from '../dataBackend';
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
      const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      if (!user?.uid || !sessionId || !definition || (!d1 && !adminDb)) return c.json({ success: false, error: 'SESSION_MANAGEMENT_REQUIRES_USER_SESSION' }, 403);
      // Device-doc authority: the device doc is the only auth record; the
      // retired root doc (#937) is never consulted.
      let callerData: Record<string, unknown>;
      let devices: Array<any>;
      if (d1) {
        const callerRow = await getSession(d1, user.role, user.uid, sessionId);
        if (!callerRow || callerRow.isActive !== true || callerRow.sessionId !== sessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
        callerData = d1RecordToSummaryData(callerRow);
        devices = await listDeviceSessionsD1(d1, user.role, user.uid);
      } else {
        const callerSession = await adminDb.doc(`${definition.sessions}/${user.uid}/sessions/${sessionId}`).get();
        callerData = callerSession.exists ? callerSession.data() || {} : {};
        if (!callerSession.exists || callerData.isActive !== true || callerData.sessionId !== sessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
        devices = (await adminDb.collection(`${definition.sessions}/${user.uid}/sessions`).get()).docs;
      }
      // "Current" is the caller's authenticated device, not the entity's
      // preferred/root marker; multiple active devices are allowed.
      const currentSessionId = sessionId;
      const sessions = devices.map((entry: any) => d1
        ? toSessionSummary(entry.sessionId, d1RecordToSummaryData(entry), currentSessionId)
        : toSessionSummary(entry.id, entry.data() || {}, currentSessionId));
      if (sessions.length === 0) sessions.push(toSessionSummary(sessionId, callerData, currentSessionId));
      return c.json({ success: true, sessions });
    } catch (error: any) {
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
      const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      if (!user?.uid || !callerSessionId || !definition || !/^[a-f0-9]{64}$/.test(sessionKey) || (!d1 && !adminDb)) return c.json({ success: false, error: 'INVALID_SESSION_KEY' }, 400);
      if (d1) {
        const callerRow = await getSession(d1, user.role, user.uid, callerSessionId);
        if (!callerRow || callerRow.isActive !== true || callerRow.sessionId !== callerSessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
      } else {
        const callerSnap = await adminDb.doc(`${definition.sessions}/${user.uid}/sessions/${callerSessionId}`).get();
        if (!callerSnap.exists || callerSnap.data()?.isActive !== true || callerSnap.data()?.sessionId !== callerSessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
      }
      const devices = d1
        ? await listDeviceSessionsD1(d1, user.role, user.uid)
        : (await adminDb.collection(`${definition.sessions}/${user.uid}/sessions`).get()).docs;
      const target = devices.find((entry: any) => hashSessionId(d1 ? entry.sessionId : entry.id) === sessionKey);
      if (!target) return c.json({ success: false, error: 'SESSION_NOT_FOUND' }, 404);
      const targetId = d1 ? target.sessionId : target.id;
      // C2-b: the kick deactivates the device doc only — no marker rewrites on
      // the entity doc, and (since #937) no root doc exists to maintain. A
      // device whose session doc is inactive fails Worker auth immediately.
      if (d1) {
        await deactivateDeviceSessionD1(d1, user.role, user.uid, targetId, Date.now());
      } else {
        await target.ref.set({ isActive: false, lastActive: new Date() }, { merge: true });
      }
      return c.json({ success: true, revokedSession: sessionKey, wasCurrent: targetId === callerSessionId });
    } catch (error: any) {
      console.error('[Worker Auth] Error revoking session:', error);
      return c.json({ success: false, error: 'SESSION_REVOKE_FAILED' }, 500);
    }
  });
}
