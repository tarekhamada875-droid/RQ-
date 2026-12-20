/**
 * PIN login route — POST /api/auth/verify-pin.
 *
 * Firebase erasure PR 2 batch 9 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */
import type { WorkerApp } from '../cloudflareWorker';
import { claimWorkerSessionD1 } from '../db/writePort/sessionWrites';
import {
  getAdminPinD1,
  getPrivatePinRow,
  queryAccountWherePinD1,
  queryAccountWherePinFastD1,
  setPinFastHashByLookupHashD1,
} from '../db/writePort/pinRepo';
import type { Row } from '../db/repos/rows';
import { computeLookupHash, computePinFastHash, verifyPinFastHashMatch } from '../pinCrypto';
import { SESSION_TOKEN_TTL_MS, getSessionTokenSecret, mintSessionToken } from '../sessionTokens';
import {
  requireWorkerAuth,
  cleanPin,
  verifyPinMatch,
  isValidSessionId,
  isNewPinFormat,
  checkWorkerPinRateLimit,
  resetWorkerPinRateLimit,
} from '../sessionInfrastructure';
import type { ErrorLike } from '../errors';

export function registerPinAuthRoutes(workerApp: WorkerApp): void {
  workerApp.post('/api/auth/verify-pin', async (c) => {
    const routeStartedAt = Date.now();
    const authStartedAt = Date.now();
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
        pinLimit = await checkWorkerPinRateLimit(c.env?.PIN_RATE_LIMITER, effectiveUid, clientIp, normalizedPin);
      } catch (error: unknown) {
        console.error('[Worker Auth] PIN rate limiter unavailable:', (error as ErrorLike | null | undefined)?.message || 'unknown');
        return c.json({ success: false, error: 'RATE_LIMITER_UNAVAILABLE' }, 503);
      }
      const rateLimitMs = Date.now() - rateLimitStartedAt;
      if (pinLimit.allowed === false) {
        return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', resetAt: pinLimit.resetAt }, 429);
      }

      const collectionsToCheck: Array<{ name: string; role: 'delegate' | 'garage' }> = [
        { name: 'garages', role: 'garage' },
        { name: 'delegates', role: 'delegate' }
      ];
      const pinLookupStartedAt = Date.now();
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1 is the only backend.
      const d1 = c.env.DB;
      if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);

      // B1 fast path (2026-12-10): match on the secret-keyed fingerprint
      // first — an indexed lookup that runs no scrypt at all. Rows without a
      // fingerprint (legacy rows, or every row after a SESSION_TOKEN_SECRET
      // rotation) fall through to the scrypt path below and gain their
      // fingerprint back on that successful login (upgrade-on-login).
      const fastSecret = getSessionTokenSecret(c.env);
      const fastHash = fastSecret ? computePinFastHash(normalizedPin, fastSecret) : '';
      let adminFastRow: Row | null = null;
      let fastCollectionResults: Array<Array<{ id: string; data: Row }>> = [];
      if (fastHash) {
        [adminFastRow, ...fastCollectionResults] = await Promise.all([
          getPrivatePinRow(d1, 'auth_pin'),
          ...collectionsToCheck.map((collection) => queryAccountWherePinFastD1(d1, collection.name, fastHash))
        ]);
      }
      const adminFastMatch = Boolean(
        fastHash && fastSecret
        && verifyPinFastHashMatch(normalizedPin, adminFastRow?.pinFastHash, fastSecret)
      );
      const fastMatch = adminFastMatch || fastCollectionResults.some((results) => results.length > 0);

      let precomputedHash: string | undefined;
      let adminPinStored = '';
      let collectionResults: Array<Array<{ id: string; data: Row }>> = [];
      if (!fastMatch) {
        precomputedHash = computeLookupHash(normalizedPin);
        [adminPinStored, ...collectionResults] = await Promise.all([
          getAdminPinD1(d1),
          ...collectionsToCheck.map((collection) => queryAccountWherePinD1(d1, collection.name, normalizedPin, precomputedHash))
        ]);
      }
      const pinLookupMs = Date.now() - pinLookupStartedAt;

      const matchResolutionStartedAt = Date.now();
      const matches: Array<{ role: 'admin' | 'delegate' | 'garage'; id: string; account?: Record<string, unknown> }> = [];
      const adminMatched = fastMatch ? adminFastMatch : verifyPinMatch(normalizedPin, adminPinStored).matches;
      if (adminMatched) {
        matches.push({ role: 'admin', id: 'admin' });
      }
      const activeCollectionResults = fastMatch ? fastCollectionResults : collectionResults;
      for (let index = 0; index < collectionsToCheck.length; index += 1) {
        const collection = collectionsToCheck[index];
        for (const docSnap of activeCollectionResults[index] || []) {
          const account = { ...docSnap.data };
          delete account.pin;
          delete account.ownerPin;
          delete account.adminPin;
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
      const entityDocId = match.role === 'admin' ? 'admin' : match.id;

      const sessionClaimStartedAt = Date.now();
      const displayName = (match.account?.name as string | undefined) || (match.role === 'admin' ? 'مدير النظام' : (match.role === 'garage' ? 'مدير الجراج' : match.role));
      const now = new Date();
      let sessionToken: string | undefined;
      let sessionTokenExpiresAt: number | undefined;
      const tokenSecret = fastSecret;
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
        } catch (tokenError: unknown) {
          console.error('[Worker Auth] session token mint failed:', (tokenError as ErrorLike | null | undefined)?.message || 'unknown');
        }
      }
      // Firebase erasure PR 2 batch 9 (2026-12-08): D1-only session claim.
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

      // B1 upgrade-on-login: a legacy row that logged in through the scrypt
      // path gains its fingerprint for free — the NEXT login for this account
      // skips both scrypt computations. The lookup hash was already computed
      // on the legacy path, so the upgrade costs no extra CPU. Fire-and-forget
      // like the limiter reset: a failed upgrade only means one more slow
      // login, never a broken one.
      let fastHashUpgradeDeferred = false;
      if (!fastMatch && fastHash && precomputedHash) {
        const upgradePromise = setPinFastHashByLookupHashD1(d1, precomputedHash, fastHash)
          .catch((upgradeError: unknown) => {
            console.error('[Worker Auth] pin fast-hash upgrade failed:', (upgradeError as ErrorLike | null | undefined)?.message || 'unknown');
          });
        if (typeof executionContext?.waitUntil === 'function') {
          try {
            executionContext.waitUntil(upgradePromise);
            fastHashUpgradeDeferred = true;
          } catch {
            await upgradePromise;
          }
        } else {
          await upgradePromise;
        }
      }

      console.info('[Worker Auth] verify-pin timing', {
        correlationId,
        outcome: 'success',
        role: match.role,
        fastPath: fastMatch,
        authMs,
        rateLimitMs,
        pinLookupMs,
        matchResolutionMs,
        sessionClaimMs,
        totalMs: Date.now() - routeStartedAt,
        resetDeferred,
        fastHashUpgradeDeferred
      });

      return c.json({
        success: true,
        role: match.role,
        accountId: match.id,
        account: match.account,
        sessionClaimed: true,
        ...(sessionToken ? { sessionToken, sessionTokenExpiresAt } : {})
      });
    } catch (error: unknown) {
      console.error('[Worker Auth] Unexpected error in verify-pin:', error);
      return c.json({ success: false, error: 'حدث خطأ في الاتصال بالخادم', message: (error as ErrorLike | null | undefined)?.message || 'unknown' }, 500);
    }
  });
}
