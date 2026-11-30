/**
 * Session route handlers — /api/auth/* endpoints.
 *
 * Extracted from the original workerSessionRoutes.ts (Wave 6b).
 * Infrastructure (requireWorkerAuth, session index helpers) now
 * lives in sessionInfrastructure.ts. This file imports from there
 * and contains only the route handler registrations.
 */
import type { WorkerApp } from './cloudflareWorker';
import { withAdmin } from './routes/combinators';
import { adminDb } from './firebaseAdmin';
import { computeLookupHash, computeLegacyLookupHash, isPinLookupSaltMigrated } from './pinCrypto';
import {
  requireWorkerAuth,
  writeSessionIndex,
  updateSessionIndex,
  workerSessionDefinition,
  sessionIndexPath,
  cleanPin,
  verifyPinMatch,
  migratePinToHash,
  queryAccountWherePin,
  getAdminPin,
  checkPinAvailabilityAcrossAll,
  saveEntityPin,
  isValidSessionId,
  isNewPinFormat,
  validateNewPin,
  claimEntityActiveSessionIds,
  hashSessionId,
  removeActiveSession,
  toSessionSummary,
  canInvalidateAllSessions,
  checkWorkerPinRateLimit,
  resetWorkerPinRateLimit,
} from './sessionInfrastructure';

export function registerSessionRoutes(workerApp: WorkerApp): void {
  // Authentication routes are Fetch-native and owned by the Cloudflare Worker.
  // Keep the server-owned PIN lookup, validation, and atomic session claim here.
workerApp.post('/api/auth/verify-pin', async (c) => {
  const routeStartedAt = Date.now();
  const authStartedAt = Date.now();
  // PIN login is establishing the role session, so resolving a prior role session
  // here would add serial Firestore reads without contributing to authentication.
  const authResult = await requireWorkerAuth(c, async () => undefined, { skipRoleResolution: true });
  if (authResult instanceof Response) return authResult;
  const authMs = Date.now() - authStartedAt;

  try {
    const credentials = await c.req.json().catch(() => ({} as Record<string, any>));
    const currentUser = c.get('user');
    const effectiveUid = currentUser?.uid || '';
    const suppliedUid = typeof credentials.uid === 'string' ? credentials.uid.trim() : '';
    if (!effectiveUid) return c.json({ success: false, error: 'UNAUTHORIZED' }, 401);
    if (suppliedUid && suppliedUid !== effectiveUid) return c.json({ success: false, error: 'UID_MISMATCH' }, 401);

    const sessionId = typeof credentials.sessionId === 'string' ? credentials.sessionId.trim() : '';
    if (!sessionId) return c.json({ success: false, error: 'SESSION_ID_REQUIRED' }, 400);
    if (!isValidSessionId(sessionId)) return c.json({ success: false, error: 'INVALID_SESSION_ID' }, 400);

    const expectedRole = credentials.expectedRole;
    if (expectedRole !== undefined && expectedRole !== 'delegate') {
      return c.json({ success: false, error: 'INVALID_ROLE_SCOPE' }, 400);
    }

    const rawInput = credentials.pin || credentials.input;
    const normalizedPin = cleanPin(rawInput);
    if (!normalizedPin || !isNewPinFormat(normalizedPin)) return c.json({ success: false, error: 'بيانات الدخول غير صحيحة' });

    const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
    const rateLimitStartedAt = Date.now();
    let pinLimit: Awaited<ReturnType<typeof checkWorkerPinRateLimit>>;
    try {
      // Audit N2 (Phase 1, 2026-11-06): pass normalizedPin so the per-target-PIN
      // bucket is also checked. This caps the rate at which any specific PIN
      // value can be probed regardless of botnet size.
      pinLimit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, effectiveUid, clientIp, normalizedPin);
    } catch (error: any) {
      console.error('[Worker Auth] PIN rate limiter unavailable:', error?.message || 'unknown');
      return c.json({ success: false, error: 'RATE_LIMITER_UNAVAILABLE' }, 503);
    }
    const rateLimitMs = Date.now() - rateLimitStartedAt;
    if (pinLimit.allowed === false) {
      return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: pinLimit.resetAt }, 429);
    }

    // The legacy phone-plus-PIN login path has been removed. All roles
    // (admin, delegate, garage) log in with PIN-only — the phone field is
    // never sent by the UI and the phone-based delegate lookup was dead
    // code. Audit ref: operator decision 2026-11-07.

    const collectionsToCheck: Array<{ name: string; role: 'supervisor' | 'delegate' | 'garage' }> = [
      { name: 'garages', role: 'garage' },
      { name: 'delegates', role: 'delegate' },
      { name: 'supervisors', role: 'supervisor' }
    ];
    const pinLookupStartedAt = Date.now();
    // PERF (owner debug audit 2026-11-17, finding F3): compute the scrypt
    // lookup hashes once for the whole request and pass them to every
    // collection query — they used to be recomputed per collection (~4 extra
    // scryptSync runs of ~100ms CPU each inside the isolate).
    const precomputedHashes = {
      active: computeLookupHash(normalizedPin),
      legacy: isPinLookupSaltMigrated() ? computeLegacyLookupHash(normalizedPin) : null
    };
    const [adminPinStored, ...collectionResults] = await Promise.all([
      getAdminPin(),
      ...collectionsToCheck.map((collection) => queryAccountWherePin(collection.name, normalizedPin, precomputedHashes))
    ]);
    const pinLookupMs = Date.now() - pinLookupStartedAt;

    const matchResolutionStartedAt = Date.now();
    const matches: Array<{ role: 'admin' | 'supervisor' | 'delegate' | 'garage'; id: string; account?: any; isLegacyMatch?: boolean }> = [];
    const adminCheck = verifyPinMatch(normalizedPin, adminPinStored);
    if (adminCheck.matches) {
      matches.push({ role: 'admin', id: 'admin', isLegacyMatch: adminCheck.isLegacy });
      if (adminCheck.isLegacy && !expectedRole) await migratePinToHash('admin_settings', 'auth_pin', normalizedPin);
    }

    for (let index = 0; index < collectionsToCheck.length; index += 1) {
      const collection = collectionsToCheck[index];
      for (const docSnap of collectionResults[index] || []) {
        const account = { ...(docSnap as any).data };
        delete account.pin;
        delete account.ownerPin;
        delete account.adminPin;
        delete account.pinLookupHash;
        matches.push({ role: collection.role, id: docSnap.id, account: { id: docSnap.id, ...account }, isLegacyMatch: docSnap.isLegacyMatch });
        if (docSnap.isLegacyMatch && !expectedRole && collection.role !== 'supervisor') {
          await migratePinToHash(collection.name, docSnap.id, normalizedPin);
        }
      }
    }
    const matchResolutionMs = Date.now() - matchResolutionStartedAt;

    if (matches.length > 1) return c.json({ success: false, error: 'PIN_NOT_UNIQUE' });
    if (matches.length === 0) return c.json({ success: false, error: 'بيانات الدخول غير صحيحة' });

    const match = matches[0];
    // Keep legacy Supervisor PINs reserved during retirement, but never issue a session.
    if (match.role === 'supervisor') return c.json({ success: false, error: 'بيانات الدخول غير صحيحة' });
    if (expectedRole && match.role !== expectedRole) {
      return c.json({ success: false, error: 'بيانات الدخول غير صحيحة' });
    }
    if (expectedRole === 'delegate' && match.isLegacyMatch) {
      await migratePinToHash('delegates', match.id, normalizedPin);
    }

    const sessionDef = workerSessionDefinition(match.role);
    const entityColl = sessionDef?.entity || '';
    const secColl = sessionDef?.sessions || '';
    const entityDocId = match.role === 'admin' ? 'auth_pin' : match.id;

    const sessionClaimStartedAt = Date.now();
    await adminDb.runTransaction(async (transaction: any) => {
      const entityRef = adminDb.doc(`${entityColl}/${entityDocId}`);
      const securityRef = adminDb.doc(`${secColl}/${effectiveUid}`);
      const deviceSecurityRef = adminDb.doc(`${secColl}/${effectiveUid}/sessions/${sessionId}`);
      const entitySnap = await transaction.get(entityRef);
      const entityData = entitySnap.exists ? entitySnap.data() || {} : {};
      const activeSessionIds = await claimEntityActiveSessionIds(transaction, entityData, sessionId, secColl, effectiveUid);
      const resolvedGarageId = match.role === 'garage' ? entityDocId : '';
      const displayName = match.account?.name || (match.role === 'admin' ? 'مدير النظام' : (match.role === 'garage' ? 'مدير الجراج' : match.role));
      const sessionData = { uid: effectiveUid, role: match.role, entityId: entityDocId, garageId: resolvedGarageId, displayName, sessionId, isActive: true, lastActive: new Date(), createdAt: new Date() };
      transaction.set(entityRef, { currentSessionId: sessionId, activeSessionIds, lastActive: new Date() }, { merge: true });
      transaction.set(securityRef, sessionData, { merge: true });
      transaction.set(deviceSecurityRef, sessionData, { merge: true });
      writeSessionIndex(transaction, sessionData);
    });
    const sessionClaimMs = Date.now() - sessionClaimStartedAt;

    const rawCorrelationId = String(c.get('correlationId') || '');
    const correlationId = /^[A-Za-z0-9._:-]{1,128}$/.test(rawCorrelationId) ? rawCorrelationId : 'invalid';
    const limiterResetStartedAt = Date.now();
    const limiterResetPromise = resetWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, effectiveUid, clientIp, normalizedPin)
      .then(() => {
        console.info('[Worker Auth] verify-pin limiter reset complete', {
          correlationId,
          durationMs: Date.now() - limiterResetStartedAt
        });
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : '';
        const errorCode = /^PIN_RATE_LIMITER_[A-Z0-9_]+$/.test(message) ? message : 'UNKNOWN';
        console.error('[Worker Auth] PIN rate limiter reset failed after successful claim:', { correlationId, errorCode });
      });
    let executionContext: { waitUntil?: (promise: Promise<unknown>) => void } | undefined;
    try {
      executionContext = c.executionCtx as unknown as { waitUntil?: (promise: Promise<unknown>) => void };
    } catch {
      executionContext = undefined;
    }
    let resetDeferred = false;
    if (typeof executionContext?.waitUntil === 'function') {
      try {
        executionContext.waitUntil(limiterResetPromise);
        resetDeferred = true;
      } catch {
        await limiterResetPromise;
      }
    } else {
      await limiterResetPromise;
    }

    console.info('[Worker Auth] verify-pin timing', {
      correlationId,
      outcome: 'success',
      role: match.role,
      authMs,
      rateLimitMs,
      pinLookupMs,
      matchResolutionMs,
      sessionClaimMs,
      totalMs: Date.now() - routeStartedAt,
      resetDeferred
    });

    return c.json({ success: true, role: match.role, accountId: match.id, account: match.account, sessionClaimed: true });
  } catch (error: any) {
    console.error('[Worker Auth] Unexpected error in verify-pin:', error);
    return c.json({ success: false, error: 'حدث خطأ في الاتصال بالخادم', message: error?.message || 'unknown' }, 500);
  }
});

workerApp.post('/api/auth/verify-admin-pin', async (c) => {
  const authResult = await requireWorkerAuth(c, async () => undefined);
  if (authResult instanceof Response) return authResult;
  try {
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const normalizedPin = cleanPin(body.pin);
    if (!normalizedPin) return c.json({ valid: false });
    const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
    const limit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
    if (limit.allowed === false) return c.json({ valid: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: limit.resetAt }, 429);
    const check = verifyPinMatch(normalizedPin, await getAdminPin());
    if (check.matches) await resetWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
    return c.json({ valid: check.matches });
  } catch (error: any) {
    console.error('[Worker Auth] Error verifying admin PIN:', error?.message || 'unknown');
    return c.json({ valid: false, error: 'SERVER_ERROR' }, 500);
  }
});

workerApp.post('/api/auth/check-pin-availability', async (c) => {
  const authResult = await requireWorkerAuth(c, async () => undefined);
  if (authResult instanceof Response) return authResult;
  try {
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const normalizedPin = cleanPin(body.pin);
    if (!normalizedPin) return c.json({ taken: false });
    const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
    // Audit N2: pass normalizedPin so the per-target-PIN bucket is checked.
    const limit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedPin);
    if (limit.allowed === false) return c.json({ taken: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: limit.resetAt }, 429);
    const result = await checkPinAvailabilityAcrossAll(normalizedPin, typeof body.excludeId === 'string' ? body.excludeId : undefined);
    return c.json({ taken: Boolean(result.taken) });
  } catch (error: any) {
    console.error('[Worker Auth] Error checking PIN availability:', error?.message || 'unknown');
    return c.json({ taken: false, error: 'SERVER_ERROR' }, 500);
  }
});

workerApp.post('/api/admin/update-pin', async (c) => {
  const authResult = await requireWorkerAuth(c, async () => undefined);
  if (authResult instanceof Response) return authResult;
  return withAdmin(async () => {
  try {
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const normalizedNewPin = validateNewPin(body.newPin, 'newPin');
    const normalizedCurrentPin = cleanPin(body.currentPin);
    if (!normalizedCurrentPin) return c.json({ success: false, error: 'CURRENT_PIN_REQUIRED' }, 400);
    const storedPin = await getAdminPin();
    if (!storedPin) return c.json({ success: false, error: 'ADMIN_PIN_NOT_CONFIGURED' }, 500);
    if (!verifyPinMatch(normalizedCurrentPin, storedPin).matches) return c.json({ success: false, error: 'CURRENT_PIN_INCORRECT' }, 400);
    // Audit fix (2026-11-21): rate-limit the availability probe — the route
    // answers "is this PIN taken anywhere" for arbitrary candidate PINs.
    const clientIp = c.req.header('cf-connecting-ip') || 'unknown';
    const probeLimit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, c.get('user')?.uid || '', clientIp, normalizedNewPin);
    if (probeLimit.allowed === false) return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: probeLimit.resetAt }, 429);
    const pinCheck = await checkPinAvailabilityAcrossAll(normalizedNewPin, 'auth_pin');
    if (pinCheck.taken) return c.json({ success: false, error: 'PIN_ALREADY_TAKEN', takenBy: { name: pinCheck.name || '', role: pinCheck.role } }, 400);
    await saveEntityPin('admin_settings', 'auth_pin', normalizedNewPin);
    await adminDb.doc('admin_settings/auth_pin').set({ pin: null, pinLookupHash: null, updatedAt: new Date() }, { merge: true });

    // Invalidate all other admin sessions — the PIN changed, so any other
    // device that's logged in with the OLD PIN should be kicked out.
    // The caller (who just changed the PIN) stays logged in.
    const callerSessionId = (c.req.header('x-session-id') || '').trim();
    const callerUid = c.get('user')?.uid || '';
    if (callerSessionId && callerUid) {
      try {
        const rootRef = adminDb.doc(`admin_sessions/${callerUid}`);
        const rootSnap = await rootRef.get();
        const rootData = rootSnap.exists ? rootSnap.data() || {} : {};
        const allSessionIds: string[] = Array.isArray(rootData.activeSessionIds) ? rootData.activeSessionIds : [];
        const otherSessionIds = allSessionIds.filter((id: string) => id !== callerSessionId);
        for (const otherId of otherSessionIds) {
          await adminDb.doc(`admin_sessions/${callerUid}/sessions/${otherId}`).set({ isActive: false, lastActive: new Date() }, { merge: true });
        }
        if (otherSessionIds.length > 0) {
          await rootRef.set({ activeSessionIds: [callerSessionId], currentSessionId: callerSessionId }, { merge: true });
          await adminDb.doc('admin_settings/auth_pin').set({ activeSessionIds: [callerSessionId], currentSessionId: callerSessionId }, { merge: true });
        }
      } catch (invalidateErr) {
        // Non-fatal — the PIN was changed successfully, session cleanup is best-effort.
        console.error('[Worker Admin] Session invalidation after PIN change failed:', invalidateErr);
      }
    }

    return c.json({ success: true });
  } catch (error: any) {
    console.error('[Worker Admin] Error updating PIN:', error?.message || 'unknown');
    return c.json({ success: false, error: error?.message || 'SERVER_ERROR' }, 400);
  }
  })(c);
});

workerApp.post('/api/auth/claim-admin-session', async (c) => {
  const authResult = await requireWorkerAuth(c, async () => undefined);
  if (authResult instanceof Response) return authResult;
  try {
    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const effectiveUid = c.get('user')?.uid || '';
    const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    if (!effectiveUid || !uid || !sessionId) return c.json({ success: false, error: 'INVALID_PARAMS' }, 400);
    if (!isValidSessionId(sessionId)) return c.json({ success: false, error: 'INVALID_SESSION_ID' }, 400);
    if (uid !== effectiveUid) return c.json({ success: false, error: 'UID_MISMATCH' }, 401);
    const existing = await adminDb.doc(`admin_sessions/${effectiveUid}`).get();
    const existingData = existing.exists ? existing.data() || {} : {};
    const pinCheck = body.pin ? verifyPinMatch(cleanPin(body.pin), await getAdminPin()) : { matches: false };
    if (!pinCheck.matches && !(existingData.isActive === true && existingData.sessionId === sessionId)) return c.json({ success: false, error: 'INVALID_ADMIN_PIN' }, 403);
    await adminDb.runTransaction(async (transaction: any) => {
      const entityRef = adminDb.doc('admin_settings/auth_pin');
      const rootRef = adminDb.doc(`admin_sessions/${effectiveUid}`);
      const deviceRef = adminDb.doc(`admin_sessions/${effectiveUid}/sessions/${sessionId}`);
      const entitySnap = await transaction.get(entityRef);
      const entityData = entitySnap.exists ? entitySnap.data() || {} : {};
      const activeSessionIds = await claimEntityActiveSessionIds(transaction, entityData, sessionId, 'admin_sessions', effectiveUid);
      const sessionData = { uid: effectiveUid, role: 'admin', entityId: 'auth_pin', sessionId, isActive: true, lastActive: new Date(), createdAt: new Date() };
      transaction.set(entityRef, { currentSessionId: sessionId, activeSessionIds, lastActive: new Date() }, { merge: true });
      transaction.set(rootRef, { ...sessionData, currentSessionId: sessionId, activeSessionIds }, { merge: true });
      transaction.set(deviceRef, sessionData, { merge: true });
      writeSessionIndex(transaction, sessionData);
    });
    return c.json({ success: true, sessionClaimed: true });
  } catch (error: any) {
    console.error('[Worker Auth] Error claiming admin session:', error?.message || 'unknown');
    return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
  }
});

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
    if (!lastActive || Date.now() - lastActive > 24 * 60 * 60 * 1000) {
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
        await deviceRef.set({ isActive: false }, { merge: true });
        const rootData = rootSnap.exists ? rootSnap.data() || {} : {};
        const remaining = removeActiveSession(rootData, sessionId);
        await rootRef.set({
          activeSessionIds: remaining,
          ...(rootData.sessionId === sessionId ? { sessionId: remaining.at(-1) ?? null, isActive: remaining.length > 0 } : {})
        }, { merge: true });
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
    // PR E (wiring audit): the firestore.rules session helpers read the ROOT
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
    const entityId = typeof body.entityId === 'string' ? body.entityId.trim() : '';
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
    const targetEntityId = role === 'admin' ? 'auth_pin' : entityId;
    if (!definition) return c.json({ success: false, error: 'INVALID_ROLE' }, 400);

    if (targetEntityId) {
      const entityRef = adminDb.doc(`${definition.entity}/${targetEntityId}`);
      const entitySnap = await entityRef.get();
      if (entitySnap.exists) {
        const data = entitySnap.data() || {};
        const remaining = removeActiveSession(data, sessionId);
        await entityRef.set({
          activeSessionIds: remaining,
          ...(data.currentSessionId === sessionId ? { currentSessionId: remaining.at(-1) ?? null } : {})
        }, { merge: true });
      }
    }

    const rootRef = adminDb.doc(`${definition.sessions}/${targetUid}`);
    const rootSnap = await rootRef.get();
    if (rootSnap.exists) {
      const rootData = rootSnap.data() || {};
      const remaining = removeActiveSession(rootData, sessionId);
      const rootWasReleased = rootData.sessionId === sessionId || rootData.currentSessionId === sessionId;
      await rootRef.set({
        activeSessionIds: remaining,
        ...(rootData.currentSessionId === sessionId ? { currentSessionId: remaining.at(-1) ?? null } : {}),
        ...(rootWasReleased ? { sessionId: remaining.at(-1) ?? null, isActive: remaining.length > 0, lastActive: new Date() } : {})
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
    const rootRef = adminDb.doc(`admin_sessions/${targetUid}`);
    const rootSnap = await rootRef.get();
    const rootData = rootSnap.exists ? rootSnap.data() || {} : {};
    const remaining = removeActiveSession(rootData, sessionId);
    await rootRef.set({ activeSessionIds: remaining, sessionId: remaining.at(-1) ?? null, currentSessionId: remaining.at(-1) ?? null, isActive: remaining.length > 0, lastActive: new Date() }, { merge: true });
    const entityRef = adminDb.doc('admin_settings/auth_pin');
    const entitySnap = await entityRef.get();
    if (entitySnap.exists) await entityRef.set({ activeSessionIds: removeActiveSession(entitySnap.data() || {}, sessionId), currentSessionId: remaining.at(-1) ?? null }, { merge: true });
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
    // + ≤450*3 writes (session + session_index + entity marker) + ≤1
    // batch commit. Bounded memory + bounded subrequests per chunk.
    const SESSION_PAGE_SIZE = 450; // matches Firestore batch write limit
    let invalidatedSessions = 0;
    let clearedEntityMarkers = 0;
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

          const entityId = entry.fixedEntityId || sessionData.entityId;
          if (entityId) {
            const entityRef = adminDb.doc(`${entry.entityCollection}/${entityId}`);
            batch.set(entityRef, { currentSessionId: null, activeSessionIds: [], lastActive: now }, { merge: true });
            batchWrites += 1;
            clearedEntityMarkers += 1;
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
    return c.json({ success: true, invalidatedSessions, clearedEntityMarkers });
  } catch (error: any) {
    console.error('[Worker Auth] Error invalidating all sessions:', error);
    return c.json({ success: false, error: 'SERVER_ERROR' }, 500);
  }
});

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
    const rootRef = adminDb.doc(`${definition.sessions}/${user.uid}`);
    const rootSnap = await rootRef.get();
    const devices = await adminDb.collection(`${definition.sessions}/${user.uid}/sessions`).get();
    const target = devices.docs.find((doc: any) => hashSessionId(doc.id) === sessionKey);
    if (!target) return c.json({ success: false, error: 'SESSION_NOT_FOUND' }, 404);
    const targetData = target.data() || {};
    const entityId = user.role === 'admin' ? 'auth_pin' : targetData.entityId;
    const entityRef = entityId ? adminDb.doc(`${definition.entity}/${entityId}`) : null;
    const entitySnap = entityRef ? await entityRef.get() : null;
    const remainingRoot = removeActiveSession(rootSnap.exists ? rootSnap.data() || {} : {}, target.id);
    await target.ref.set({ isActive: false, lastActive: new Date() }, { merge: true });
    await rootRef.set({ activeSessionIds: remainingRoot, ...(rootSnap.data()?.currentSessionId === target.id ? { currentSessionId: remainingRoot.at(-1) ?? null } : {}) }, { merge: true });
    if (entityRef && entitySnap?.exists) await entityRef.set({ activeSessionIds: removeActiveSession(entitySnap.data() || {}, target.id), ...(entitySnap.data()?.currentSessionId === target.id ? { currentSessionId: remainingRoot.at(-1) ?? null } : {}) }, { merge: true });
    return c.json({ success: true, revokedSession: sessionKey, wasCurrent: target.id === callerSessionId });
  } catch (error: any) {
    console.error('[Worker Auth] Error revoking session:', error);
    return c.json({ success: false, error: 'SESSION_REVOKE_FAILED' }, 500);
  }
});

}
