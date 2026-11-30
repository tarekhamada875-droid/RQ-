/**
 * Device session routes — list the caller's devices and revoke one device
 * by its hashed session key. Split from workerSessionRoutes.ts (F1, pure
 * moves).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import {
  requireWorkerAuth,
  workerSessionDefinition,
  toSessionSummary,
  hashSessionId,
} from '../sessionInfrastructure';

export function registerDeviceSessionRoutes(workerApp: WorkerApp): void {
  workerApp.get('/api/auth/sessions', async (c) => {
    const authResult = await requireWorkerAuth(c, async () => undefined);
    if (authResult instanceof Response) return authResult;
    try {
      const user = c.get('user');
      const sessionId = (c.req.header('x-session-id') || '').trim();
      const definition = workerSessionDefinition(user?.role);
      if (!user?.uid || !sessionId || !definition || !adminDb) return c.json({ success: false, error: 'SESSION_MANAGEMENT_REQUIRES_USER_SESSION' }, 403);
      const rootSnap = await adminDb.doc(`${definition.sessions}/${user.uid}`).get();
      const currentRoot = rootSnap.exists ? rootSnap.data() || {} : {};
      const callerSession = await adminDb.doc(`${definition.sessions}/${user.uid}/sessions/${sessionId}`).get();
      const callerData = callerSession.exists ? callerSession.data() || {} : currentRoot;
      if (!callerSession.exists && !rootSnap.exists || callerData.isActive !== true || callerData.sessionId !== sessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
      const devices = await adminDb.collection(`${definition.sessions}/${user.uid}/sessions`).get();
      // "Current" is the caller's authenticated device, not the entity's
      // preferred/root marker; multiple active devices are allowed.
      const currentSessionId = sessionId;
      const sessions = devices.docs.map((doc: any) => toSessionSummary(doc.id, doc.data() || {}, currentSessionId));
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
      if (!user?.uid || !callerSessionId || !definition || !/^[a-f0-9]{64}$/.test(sessionKey) || !adminDb) return c.json({ success: false, error: 'INVALID_SESSION_KEY' }, 400);
      const callerSnap = await adminDb.doc(`${definition.sessions}/${user.uid}/sessions/${callerSessionId}`).get();
      if (!callerSnap.exists || callerSnap.data()?.isActive !== true || callerSnap.data()?.sessionId !== callerSessionId) return c.json({ success: false, error: 'SESSION_INVALID' }, 401);
      const devices = await adminDb.collection(`${definition.sessions}/${user.uid}/sessions`).get();
      const target = devices.docs.find((doc: any) => hashSessionId(doc.id) === sessionKey);
      if (!target) return c.json({ success: false, error: 'SESSION_NOT_FOUND' }, 404);
      // C2-b: the kick deactivates the device doc only — no marker rewrites on
      // the root or entity docs. A device whose session doc is inactive fails
      // Worker auth immediately; its rules access decays with the root doc's
      // 24h freshness window (or the next invalidate-all).
      await target.ref.set({ isActive: false, lastActive: new Date() }, { merge: true });
      return c.json({ success: true, revokedSession: sessionKey, wasCurrent: target.id === callerSessionId });
    } catch (error: any) {
      console.error('[Worker Auth] Error revoking session:', error);
      return c.json({ success: false, error: 'SESSION_REVOKE_FAILED' }, 500);
    }
  });
}
