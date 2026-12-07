/**
 * Session lifecycle routes — validate-or-refresh, release (self/admin),
 * and the fleet-wide invalidate-all sweep. Split from
 * workerSessionRoutes.ts (F1, pure moves).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { resolveDataBackend } from '../dataBackend';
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
  updateSessionIndex,
  workerSessionDefinition,
  sessionIndexPath,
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
      const secColl = sessionDef?.sessions || '';
      const entityColl = sessionDef?.entity || '';
      if (!secColl || !entityColl) return c.json({ success: false, valid: false, error: 'INVALID_ROLE' });

      const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      const deviceRef = d1 ? null : adminDb.doc(`${secColl}/${effectiveUid}/sessions/${sessionId}`);
      let sessionData: Record<string, any>;
      if (d1) {
        const deviceRow = await getSession(d1, role, effectiveUid, sessionId);
        if (!deviceRow) return c.json({ success: false, valid: false, error: 'SESSION_NOT_FOUND' });
        sessionData = {
          isActive: deviceRow.isActive,
          sessionId: deviceRow.sessionId,
          role: deviceRow.role,
          entityId: deviceRow.entityId,
          lastActive: deviceRow.lastActive
        };
      } else {
        const deviceSnap = await deviceRef!.get();
        if (!deviceSnap.exists) return c.json({ success: false, valid: false, error: 'SESSION_NOT_FOUND' });
        sessionData = deviceSnap.data() || {};
      }
      if (!sessionData.isActive || sessionData.sessionId !== sessionId) return c.json({ success: false, valid: false, error: 'SESSION_INVALID' });
      if (sessionData.role && sessionData.role !== role) return c.json({ success: false, valid: false, error: 'INVALID_ROLE' });

      const lastActiveValue = sessionData.lastActive;
      const lastActive = typeof lastActiveValue === 'number'
        ? lastActiveValue
        : (lastActiveValue?.toDate ? lastActiveValue.toDate().getTime() : new Date(lastActiveValue || 0).getTime());
      if (!lastActive || Date.now() - lastActive > SESSION_IDLE_EXPIRY_MS) {
        if (d1) await revokeWorkerSessionD1(d1, role, effectiveUid, sessionId);
        else {
          await deviceRef!.set({ isActive: false }, { merge: true });
          await updateSessionIndex(effectiveUid, sessionId, { isActive: false });
        }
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
        const entityExists = d1
          ? await sessionEntityExistsD1(d1, entityColl, targetEntityId)
          : (await adminDb.doc(`${entityColl}/${targetEntityId}`).get()).exists;
        if (!entityExists) {
          // The account is gone — terminal for every session under it. This
          // device's doc + index entry are deactivated now; the legacy root
          // doc (if any) is left alone and is drained by the nightly
          // growthCleanup retention sweep.
          if (d1) await revokeWorkerSessionD1(d1, role, effectiveUid, sessionId);
          else {
            await deviceRef!.set({ isActive: false }, { merge: true });
            await updateSessionIndex(effectiveUid, sessionId, { isActive: false });
          }
          return c.json({ success: false, valid: false, error: 'SESSION_REVOKED' });
        }
        // Skip the entity.lastActive write — it's audit-only and adds 1 write per
        // heartbeat. The deviceRef.lastActive + session_index.lastActive are sufficient
        // for the session freshness check.
      }
      const now = new Date();
      if (d1) await touchWorkerSessionD1(d1, role, effectiveUid, sessionId, now.getTime());
      else {
        await deviceRef!.set({ lastActive: now, isActive: true }, { merge: true });
        await updateSessionIndex(effectiveUid, sessionId, { isActive: true, lastActive: now });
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

      const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      let authorized = verifiedUid === targetUid;
      if (!authorized) {
        if (d1) {
          // Root session docs are retired residue (#937); the live D1
          // equivalent of the fs root-doc check is any active admin session
          // row for the verified uid.
          const adminRows = await listDeviceSessionsD1(d1, 'admin', verifiedUid);
          authorized = adminRows.some((row) => row.isActive === true);
        } else {
          const adminSnap = await adminDb.doc(`admin_sessions/${verifiedUid}`).get();
          authorized = Boolean(adminSnap.exists && adminSnap.data()?.isActive);
        }
      }
      if (!authorized) return c.json({ success: false, error: 'FORBIDDEN: Unauthorized session release' }, 403);

      const definition = workerSessionDefinition(role);
      if (!definition) return c.json({ success: false, error: 'INVALID_ROLE' }, 400);

      // C2-b (owner decision 2026-11-29): no entity marker bookkeeping — the
      // entity doc is never written by session lifecycle routes. Root session
      // docs are retired (#937): the release deactivates the device doc and
      // the index entry, nothing else.
      if (d1) await revokeWorkerSessionD1(d1, role, targetUid, sessionId, Date.now());
      else {
        await adminDb.doc(`${definition.sessions}/${targetUid}/sessions/${sessionId}`).set({ isActive: false, lastActive: new Date() }, { merge: true });
        await updateSessionIndex(targetUid, sessionId, { isActive: false });
      }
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
      const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      // C2-b: no entity marker write; root session docs are retired (#937).
      if (d1) await revokeWorkerSessionD1(d1, 'admin', targetUid, sessionId, Date.now());
      else {
        await adminDb.doc(`admin_sessions/${targetUid}/sessions/${sessionId}`).set({ isActive: false, lastActive: new Date() }, { merge: true });
        await updateSessionIndex(targetUid, sessionId, { isActive: false });
      }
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

      const d1 = resolveDataBackend(c.env) === 'd1' ? c.env.DB : null;
      if (d1) {
        const invalidatedSessions = await invalidateAllSessionsD1(d1, Date.now());
        return c.json({ success: true, invalidatedSessions });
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
