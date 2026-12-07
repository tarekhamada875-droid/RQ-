/**
 * PIN login route — POST /api/auth/verify-pin.
 *
 * The authentication hot path: per-target-PIN rate limiting, parallel
 * collection lookups with precomputed scrypt hashes, and the two-write
 * session claim (device doc is the authentication record). Split from
 * workerSessionRoutes.ts (F1, pure move).
 */
import type { WorkerApp } from '../cloudflareWorker';
import { adminDb } from '../firebaseAdmin';
import { resolveDataBackend } from '../dataBackend';
import { claimWorkerSessionD1 } from '../db/writePort/sessionWrites';
import { getAdminPinD1, queryAccountWherePinD1 } from '../db/writePort/pinRepo';
import { computeLookupHash } from '../pinCrypto';
import { SESSION_TOKEN_TTL_MS, getSessionTokenSecret, mintSessionToken } from '../sessionTokens';
import {
  requireWorkerAuth,
  writeSessionIndex,
  workerSessionDefinition,
  cleanPin,
  verifyPinMatch,
  queryAccountWherePin,
  getAdminPin,
  isValidSessionId,
  isNewPinFormat,
  checkWorkerPinRateLimit,
  resetWorkerPinRateLimit,
} from '../sessionInfrastructure';

export function registerPinAuthRoutes(workerApp: WorkerApp): void {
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

      const collectionsToCheck: Array<{ name: string; role: 'delegate' | 'garage' }> = [
        { name: 'garages', role: 'garage' },
        { name: 'delegates', role: 'delegate' }
      ];
      const pinLookupStartedAt = Date.now();
      // PERF (owner debug audit 2026-11-17, finding F3): compute the scrypt
      // lookup hashes once for the whole request and pass them to every
      // collection query — they used to be recomputed per collection (~4 extra
      // scryptSync runs of ~100ms CPU each inside the isolate).
      const precomputedHash = computeLookupHash(normalizedPin);
      const useD1 = resolveDataBackend(c.env) === 'd1';
      const d1 = useD1 ? c.env.DB : null;
      if (useD1 && !d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const [adminPinStored, ...collectionResults] = await Promise.all([
        d1 ? getAdminPinD1(d1) : getAdminPin(),
        ...collectionsToCheck.map((collection) => d1
          ? queryAccountWherePinD1(d1, collection.name, normalizedPin, precomputedHash)
          : queryAccountWherePin(collection.name, normalizedPin, precomputedHash))
      ]);
      const pinLookupMs = Date.now() - pinLookupStartedAt;

      const matchResolutionStartedAt = Date.now();
      const matches: Array<{ role: 'admin' | 'delegate' | 'garage'; id: string; account?: any }> = [];
      const adminCheck = verifyPinMatch(normalizedPin, adminPinStored);
      if (adminCheck.matches) {
        matches.push({ role: 'admin', id: 'admin' });
      }

      for (let index = 0; index < collectionsToCheck.length; index += 1) {
        const collection = collectionsToCheck[index];
        for (const docSnap of collectionResults[index] || []) {
          const account = { ...(docSnap as any).data };
          delete account.pin;
          delete account.ownerPin;
          delete account.adminPin;
          delete account.pinLookupHash;
          matches.push({ role: collection.role, id: docSnap.id, account: { id: docSnap.id, ...account } });
        }
      }
      const matchResolutionMs = Date.now() - matchResolutionStartedAt;

      if (matches.length > 1) return c.json({ success: false, error: 'PIN_NOT_UNIQUE' });
      if (matches.length === 0) return c.json({ success: false, error: 'بيانات الدخول غير صحيحة' });

      const match = matches[0];
      if (expectedRole && match.role !== expectedRole) {
        return c.json({ success: false, error: 'بيانات الدخول غير صحيحة' });
      }
      const sessionDef = workerSessionDefinition(match.role);
      const secColl = sessionDef?.sessions || '';
      const entityDocId = match.role === 'admin' ? 'auth_pin' : match.id;

      const sessionClaimStartedAt = Date.now();
      // C2 (owner decision 2026-11-29: one PIN may be live on several devices):
      // login claims nothing and evicts nobody. The device doc is the
      // authentication record; session_index stays the uid→entity map the
      // Worker's cache-miss auth path reads. Root session docs are retired
      // (#937) — their only reader was the firestore.rules freshness gate,
      // which denies all client access since #934, so login writes two docs.
      // Two phones logging in with the same PIN never contend, and the entity
      // doc is never written at login.
      const displayName = match.account?.name || (match.role === 'admin' ? 'مدير النظام' : (match.role === 'garage' ? 'مدير الجراج' : match.role));
      const now = new Date();
      // Phase 1 (PR 1, 2026-12-06): mint the Worker-issued session token for
      // this login. The device doc remains the authorization record; the
      // token is a credential whose expiry is recorded here for diagnostics.
      // Mint failure is non-fatal while the browser still authenticates with
      // Firebase tokens (PR 2 flips it) — the login succeeds without a token
      // and the omission is logged loudly, never silently swallowed.
      let sessionToken: string | undefined;
      let sessionTokenExpiresAt: number | undefined;
      const tokenSecret = getSessionTokenSecret(c.env);
      if (tokenSecret) {
        try {
          const minted = await mintSessionToken(
            { uid: effectiveUid, role: match.role, garageId: match.role === 'garage' ? entityDocId : null, deviceId: sessionId },
            tokenSecret
          );
          if (minted) {
            sessionToken = minted;
            sessionTokenExpiresAt = Date.now() + SESSION_TOKEN_TTL_MS;
          }
        } catch (tokenError: any) {
          console.error('[Worker Auth] session token mint failed:', tokenError?.message || 'unknown');
        }
      }
      const sessionData = { uid: effectiveUid, role: match.role, entityId: entityDocId, garageId: match.role === 'garage' ? entityDocId : '', displayName, sessionId, isActive: true, lastActive: now, createdAt: now, ...(sessionTokenExpiresAt ? { sessionTokenExpiresAt: new Date(sessionTokenExpiresAt) } : {}) };
      if (d1) {
        await claimWorkerSessionD1(d1, {
          uid: effectiveUid,
          role: match.role,
          entityId: entityDocId,
          garageId: match.role === 'garage' ? entityDocId : '',
          displayName,
          sessionId,
          isActive: true,
          lastActive: now.getTime(),
          createdAt: now.getTime(),
          ...(sessionTokenExpiresAt ? { sessionTokenExpiresAt } : {})
        });
      } else {
        await Promise.all([
          adminDb.doc(`${secColl}/${effectiveUid}/sessions/${sessionId}`).set(sessionData, { merge: true }),
          Promise.resolve(writeSessionIndex(null, sessionData)),
        ]);
      }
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

      return c.json({
        success: true,
        role: match.role,
        accountId: match.id,
        account: match.account,
        sessionClaimed: true,
        ...(sessionToken ? { sessionToken, sessionTokenExpiresAt } : {})
      });
    } catch (error: any) {
      console.error('[Worker Auth] Unexpected error in verify-pin:', error);
      return c.json({ success: false, error: 'حدث خطأ في الاتصال بالخادم', message: error?.message || 'unknown' }, 500);
    }
  });
}
