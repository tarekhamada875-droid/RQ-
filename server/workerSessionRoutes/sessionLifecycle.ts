/**
 * Session lifecycle routes — validate-or-refresh, release (self/admin),
 * and the fleet-wide invalidate-all sweep. Split from
 * workerSessionRoutes.ts (F1, pure moves).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import {
  requireWorkerAuth,
  updateSessionIndex,
  workerSessionDefinition,
  sessionIndexPath,
  isValidSessionId,
  canInvalidateAllSessions,
  SESSION_IDLE_EXPIRY_MS,
} from '../sessionInfrastructure';

// C2-b: the marker arrays are gone, so the release paths derive "is another
// device still live?" from the device subcollection itself (one cold-path
// query per release/logout — never on the money hot path). Returns the id of
// the most recently active surviving device, or null when none remain.
async function nextActiveDeviceSummary(sessionsRoot: string, uid: string, releasedSessionId: string): Promise<string | null> {
  const devicesSnap = await adminDb!.collection(`${sessionsRoot}/${uid}/sessions`).get();
  const toMs = (value: any): number => {
    if (!value) return 0;
    if (typeof value?.toDate === 'function') return value.toDate().getTime();
    if (value instanceof Date) return value.getTime();
    return new Date(value).getTime() || 0;
  };
  const survivors = devicesSnap.docs
    .filter((doc: any) => doc.id !== releasedSessionId && (doc.data() || {}).isActive === true)
    .sort((a: any, b: any) => toMs((b.data() || {}).lastActive) - toMs((a.data() || {}).lastActive));
  return survivors[0]?.id ?? null;
}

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

      if (role === 'supervisor') return c.json({ success: false, valid: false, error: 'ROLE_RETIRED' }, 403);
      const sessionDef = workerSessionDefinition(role);
      const secColl = sessionDef?.sessions || '';
      const entityColl = sessionDef?.entity || '';
      if (!secColl || !entityColl) return c.json({ success: false, valid: false, error: 'INVALID_ROLE' });

      const rootRef = adminDb.doc(`${secColl}/${effectiveUid}`);
      const deviceRef = adminDb.doc(`${secColl}/${effectiveUid}/sessions/${sessionId}`);
      const rootSnap = await rootRef.get();
      const deviceSnap = await deviceRef.get();
      const sessionSnap = deviceSnap.exists ? deviceSnap : rootSnap;
      if (!sessionSnap.exists) return c.json({ success: false, valid: false, error: 'SESSION_NOT_FOUND' });
      const sessionData = sessionSnap.data() || {};
      if (!sessionData.isActive || sessionData.sessionId !== sessionId) return c.json({ success: false, valid: false, error: 'SESSION_INVALID' });
      if (sessionData.role && sessionData.role !== role) return c.json({ success: false, valid: false, error: 'INVALID_ROLE' });

      const lastActiveValue = sessionData.lastActive;
      const lastActive = lastActiveValue?.toDate ? lastActiveValue.toDate().getTime() : new Date(lastActiveValue || 0).getTime();
      if (!lastActive || Date.now() - lastActive > SESSION_IDLE_EXPIRY_MS) {
        await rootRef.set({ isActive: false }, { merge: true });
        return c.json({ success: false, valid: false, error: 'SESSION_EXPIRED' });
      }

      // Device-doc authority (2026-11-13 incident): the device session doc above
      // is the authentication record. The entity doc's activeSessionIds array is
      // advisory bookkeeping with several non-transactional writers, so it must
      // not gate validation — the previous hasActiveSession check here both
      // logged out live devices whose marker had been lost by another writer AND
      // permanently deactivated their blameless device docs (the
      // validate-then-kill amplification). Real revocation deactivates the
      // device doc itself (release-session, DELETE /api/auth/sessions/:key,
      // invalidate-all-sessions), which the isActive check above enforces.
      // Only the entity's EXISTENCE is checked: a deleted/disabled account
      // revokes the session for real.
      const targetEntityId = role === 'admin' ? 'auth_pin' : sessionData.entityId || entityId;
      if (targetEntityId) {
        const entitySnap = await adminDb.doc(`${entityColl}/${targetEntityId}`).get();
        if (!entitySnap.exists) {
          // The account is gone — terminal for every session under it. This
          // device's doc + index entry are deactivated now; the root doc (if
          // any) is left alone and goes stale by the rules' 24h freshness
          // window, since no live heartbeat remains to refresh it.
          await deviceRef.set({ isActive: false }, { merge: true });
          await updateSessionIndex(effectiveUid, sessionId, { isActive: false });
          return c.json({ success: false, valid: false, error: 'SESSION_REVOKED' });
        }
        // Skip the entity.lastActive write — it's audit-only and adds 1 write per
        // heartbeat. The deviceRef.lastActive + session_index.lastActive are sufficient
        // for the session freshness check.
      }
      const now = new Date();
      await deviceRef.set({ lastActive: now, isActive: true }, { merge: true });
      await updateSessionIndex(effectiveUid, sessionId, { isActive: true, lastActive: now });
      // Wiring audit: the firestore.rules session helpers read the ROOT
      // session doc — rules cannot reach the per-device doc, because its path
      // embeds the sessionId which rules never learn. The root's lastActive
      // used to be stamped only at login, so a live session older than 24h
      // since LOGIN would fail the rules' 24h freshness window while the Worker
      // (device-doc lastActive) still passed. Any live device's heartbeat keeps
      // the root fresh now; >24h of heartbeat silence means every device is
      // expired by the Worker's own 24h idle rule, so both gates agree.
      // Guarded: never create or resurrect a root doc here (device-doc-only
      // legacy sessions keep working; the Worker never gates on the root doc).
      if (rootSnap.exists && (rootSnap.data() || {}).isActive === true) {
        await rootRef.set({ lastActive: now }, { merge: true });
      }
      return c.json({ success: true, valid: true });
    } catch (error: any) {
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
      if (role === 'supervisor') return c.json({ success: false, error: 'ROLE_RETIRED' }, 410);

      let authorized = verifiedUid === targetUid;
      if (!authorized) {
        const adminSnap = await adminDb.doc(`admin_sessions/${verifiedUid}`).get();
        authorized = Boolean(adminSnap.exists && adminSnap.data()?.isActive);
      }
      if (!authorized) return c.json({ success: false, error: 'FORBIDDEN: Unauthorized session release' }, 403);

      const definition = workerSessionDefinition(role);
      if (!definition) return c.json({ success: false, error: 'INVALID_ROLE' }, 400);

      // C2-b (owner decision 2026-11-29): no entity marker bookkeeping — the
      // entity doc is never written by session lifecycle routes. Whether another
      // device is still live comes from the device subcollection itself, not
      // from a shared array (the 2026-11-13 incident showed how unreliable that
      // array was).
      const rootRef = adminDb.doc(`${definition.sessions}/${targetUid}`);
      const rootSnap = await rootRef.get();
      if (rootSnap.exists && (rootSnap.data() || {}).sessionId === sessionId) {
        // The released session was the root pointer: hand the pointer to the
        // most recently active surviving device, or close the root out. The
        // rules' 24h freshness gate reads this root doc, so it must stay active
        // while any other device lives and go inactive when none do.
        const nextSessionId = await nextActiveDeviceSummary(definition.sessions, targetUid, sessionId);
        await rootRef.set({
          sessionId: nextSessionId,
          isActive: nextSessionId !== null,
          lastActive: new Date()
        }, { merge: true });
      }
      await adminDb.doc(`${definition.sessions}/${targetUid}/sessions/${sessionId}`).set({ isActive: false, lastActive: new Date() }, { merge: true });
      await updateSessionIndex(targetUid, sessionId, { isActive: false });
      return c.json({ success: true });
    } catch (error: any) {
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
      // C2-b: no entity marker write, and no stub root doc creation — the root
      // is updated only when it already exists (same guard the heartbeat uses).
      // The pointer hands to the most recently active surviving admin device,
      // or closes out when none remain.
      const rootRef = adminDb.doc(`admin_sessions/${targetUid}`);
      const rootSnap = await rootRef.get();
      if (rootSnap.exists) {
        const nextSessionId = await nextActiveDeviceSummary('admin_sessions', targetUid, sessionId);
        await rootRef.set({ sessionId: nextSessionId, isActive: nextSessionId !== null, lastActive: new Date() }, { merge: true });
      }
      await adminDb.doc(`admin_sessions/${targetUid}/sessions/${sessionId}`).set({ isActive: false, lastActive: new Date() }, { merge: true });
      await updateSessionIndex(targetUid, sessionId, { isActive: false });
      return c.json({ success: true });
    } catch (error: any) {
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

      const now = new Date();
      const sessionCollList: Array<{ name: string; entityCollection: string; fixedEntityId?: string }> = [
        { name: 'admin_sessions', entityCollection: 'admin_settings', fixedEntityId: 'auth_pin' },
        { name: 'delegate_sessions', entityCollection: 'delegates' },
        { name: 'garage_sessions', entityCollection: 'garages' }
      ];

      // Audit N12 (Phase 4, 2026-11-06): paginate the session collection
      // reads + device subcollection reads. Previously this route did:
      //   Promise.all(sessionCollList.map(e => adminDb.collection(e.name).get()))
      // which fetched ALL docs from 4 collections with NO limit. For 10k+
      // sessions per collection, this returned 40k+ docs in memory at once
      // (Cloudflare Workers cap: 128MB) and each device subcollection
      // read was an N+1 query. The route would OOM or exceed the 1000-
      // subrequest cap on paid plan.
      //
      // Now: page through each collection in chunks of 450 (matching
      // Firestore's batch write limit) using startAfter cursor pagination.
      // Each chunk: 1 read (session page) + ≤450 reads (device subcolls)
      // + ≤450*2 writes (session + session_index) + ≤1 batch commit.
      // Bounded memory + bounded subrequests per chunk. (C2-b: the per-session
      // entity marker write is gone — the entity doc is never written here.)
      const SESSION_PAGE_SIZE = 450; // matches Firestore batch write limit
      let invalidatedSessions = 0;
      let batch = adminDb.batch();
      let batchWrites = 0;

      const commitBatchIfNeeded = async (force = false) => {
        if (batchWrites > 0 && (force || batchWrites >= 450)) {
          await batch.commit();
          batch = adminDb!.batch();
          batchWrites = 0;
        }
      };

      for (const entry of sessionCollList) {
        let lastDoc: any = null;
        // Page through the session collection.
        // eslint-disable-next-line no-constant-condition
        while (true) {
          let query: any = adminDb.collection(entry.name).orderBy('__name__').limit(SESSION_PAGE_SIZE);
          if (lastDoc) {
            query = query.startAfter(lastDoc);
          }
          const snapshot = await query.get();
          if (snapshot.docs.length === 0) break; // no more docs

          for (const sessionDoc of snapshot.docs) {
            const sessionData = sessionDoc.data() || {};
            if (sessionData.isActive === true) invalidatedSessions += 1;
            batch.update(sessionDoc.ref, { isActive: false, lastActive: now });
            batchWrites += 1;
            if (sessionData.uid && sessionData.sessionId) {
              batch.set(adminDb.doc(sessionIndexPath(sessionData.uid, sessionData.sessionId)), { isActive: false, updatedAt: now }, { merge: true });
              batchWrites += 1;
            }

            // Paginate the device subcollection too (was N+1 with no limit).
            let lastDeviceDoc: any = null;
            // eslint-disable-next-line no-constant-condition
            while (true) {
              let deviceQuery: any = adminDb.collection(`${entry.name}/${sessionDoc.id}/sessions`).orderBy('__name__').limit(SESSION_PAGE_SIZE);
              if (lastDeviceDoc) {
                deviceQuery = deviceQuery.startAfter(lastDeviceDoc);
              }
              const deviceSnap = await deviceQuery.get();
              if (deviceSnap.docs.length === 0) break;
              for (const deviceSession of deviceSnap.docs) {
                const deviceData = deviceSession.data() || {};
                if (deviceData.isActive === true) invalidatedSessions += 1;
                batch.update(deviceSession.ref, { isActive: false, lastActive: now });
                batchWrites += 1;
                if (deviceData.uid && deviceData.sessionId) {
                  batch.set(adminDb.doc(sessionIndexPath(deviceData.uid, deviceData.sessionId)), { isActive: false, updatedAt: now }, { merge: true });
                  batchWrites += 1;
                }
                await commitBatchIfNeeded();
              }
              lastDeviceDoc = deviceSnap.docs[deviceSnap.docs.length - 1];
              if (deviceSnap.docs.length < SESSION_PAGE_SIZE) break;
            }
            await commitBatchIfNeeded();
          }

          lastDoc = snapshot.docs[snapshot.docs.length - 1];
          if (snapshot.docs.length < SESSION_PAGE_SIZE) break; // last page
        }
      }

      await commitBatchIfNeeded(true);
      return c.json({ success: true, invalidatedSessions });
    } catch (error: any) {
      console.error('[Worker Auth] Error invalidating all sessions:', error);
      return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
    }
  });
}
