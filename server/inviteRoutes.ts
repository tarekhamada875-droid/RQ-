/**
 * PR K — invite-a-garage-owner routes (issue #1080).
 *
 * Public (unauthenticated, rate-limited):
 *   POST /api/invite/request     — submit a garage-creation request with
 *                                  server-generated PIN (shown once)
 *   GET  /api/invite/status      — check request status by phone
 *
 * Garage-scoped (existing auth):
 *   GET  /api/invite/referrals   — sender visibility ({ invitedCount, waitingFirstPurchase })
 *
 * Admin (existing auth):
 *   GET    /api/admin/invite-requests       — list pending garage requests
 *   POST   /api/admin/invite-requests/:id/approve  — approve + create garage
 *   POST   /api/admin/invite-requests/:id/reject   — reject (frees phone)
 *
 * No protected machinery modified: createGarageDoor, saveEntityPinD1,
 * creditGrantWrites, referral award, PIN hashing, and login paths are
 * WIRED, never modified.
 */
import type { WorkerApp } from './cloudflareWorker';
import { requireWorkerAuth } from './sessionInfrastructure';
import { withAdmin, withErrorHandler } from './routes/combinators';
import { normalizePhone } from './pinCrypto';
import { validateString, validateNumber, validateId } from './validation';
import { generateUniquePin } from './pinGeneration';
import { hashPinWithUniqueSalt, computeLookupHash, computePinFastHash } from './pinCrypto';
import { checkPinAvailabilityAcrossAllD1 } from './db/writePort/pinRepo';
import { findGarageIdentityConflictD1 } from './db/writePort/garageCreateWrites';
import { createGarageDoor } from './db/writePort/garageCreateWrites';
import { getSessionTokenSecret } from './sessionTokens';
import { consumeFinancialRateLimit } from './db/repos/rateLimits';
import {
  insertGarageRequest,
  findPendingRequestByPhone,
  findRequestByPhone,
  getGarageRequest,
  listPendingGarageRequests,
  updateGarageRequestStatus,
  countReferralsByGarage
} from './db/repos/garageRequests';
import { getGarage } from './db/repos/garages';
import { firstRow } from './db/repos/rows';

const INVITE_RATE_LIMIT_WINDOW_MS = 60_000;
const INVITE_RATE_LIMIT_MAX = 5;

function newEntityId(): string {
  return crypto.randomUUID().replace(/-/g, '').slice(0, 20);
}

export function registerInviteRoutes(app: WorkerApp): void {

  // ── Public: submit a garage-creation request ──────────────────────
  app.post('/api/invite/request', async (c) => {
    const d1 = c.env.DB;
    if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);

    // Rate limit (per-IP, fail-open like the existing financial limiter).
    const clientIp = c.req.header('cf-connecting-ip') || c.req.header('x-forwarded-for') || 'unknown';
    try {
      const allowed = await consumeFinancialRateLimit(d1, `invite:${clientIp}`, Date.now(), INVITE_RATE_LIMIT_WINDOW_MS, INVITE_RATE_LIMIT_MAX);
      if (!allowed) {
        return c.json({ success: false, error: 'RATE_LIMIT_EXCEEDED', code: 'RATE_LIMIT_EXCEEDED' }, 429);
      }
    } catch {
      // Fail-open: rate limiter errors don't block legitimate requests.
    }

    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const name = validateString(body.name, 'name', { min: 2, max: 100, required: true });
    const phone = normalizePhone(body.phone);
    if (!phone) return c.json({ success: false, error: 'INVALID_PHONE' }, 400);
    const hourlyRate = body.hourlyRate !== undefined
      ? validateNumber(body.hourlyRate, 'hourlyRate', { min: 0, max: 10000, required: false })
      : 0;
    const overnightRate = body.overnightRate !== undefined
      ? validateNumber(body.overnightRate, 'overnightRate', { min: 0, max: 10000, required: false })
      : 0;
    if (hourlyRate <= 0 && overnightRate <= 0) {
      return c.json({ success: false, error: 'INVALID_RATES' }, 400);
    }

    // ref validation: must be an existing, non-pending garage.
    let referredByGarageId: string | null = null;
    let referredByGarageName: string | null = null;
    if (body.ref && typeof body.ref === 'string') {
      const refGarage = await getGarage(d1, body.ref.trim());
      if (refGarage && refGarage.status !== 'pending') {
        referredByGarageId = refGarage.id;
        referredByGarageName = refGarage.name ?? null;
      }
      // Invalid/missing ref = valid request with no attribution (silently ignored).
    }

    // One pending request per phone.
    const existingPending = await findPendingRequestByPhone(d1, phone);
    if (existingPending) {
      return c.json({ success: false, error: 'REQUEST_ALREADY_PENDING' }, 409);
    }

    // Identity conflict check (name/phone vs garages + delegates).
    const conflict = await findGarageIdentityConflictD1(d1, { name, nameKey: null, phone });
    if (conflict) {
      return c.json({
        success: false,
        error: conflict.field === 'name' ? 'GARAGE_NAME_TAKEN' : 'PHONE_ALREADY_TAKEN',
        takenBy: conflict.takenBy
      }, 409);
    }

    // Generate unique PIN (collision-checked against all taken/retired PINs).
    let generatedPin: string;
    try {
      const result = await generateUniquePin(
        async (pin: string) => ({ taken: (await checkPinAvailabilityAcrossAllD1(d1, pin)).taken })
      );
      generatedPin = result.pin;
    } catch {
      return c.json({ success: false, error: 'PIN_GENERATION_FAILED' }, 500);
    }

    // Compute hashes using the SAME functions as saveEntityPinD1.
    const fastSecret = getSessionTokenSecret(c.env);
    const pinHash = hashPinWithUniqueSalt(generatedPin);
    const pinLookupHash = computeLookupHash(generatedPin);
    const pinFastHash = fastSecret ? computePinFastHash(generatedPin, fastSecret) : null;

    // Store the request (hashes only — the readable PIN is NEVER stored).
    const now = Date.now();
    const requestId = newEntityId();
    await insertGarageRequest(d1, {
      id: requestId,
      name,
      phone,
      hourlyRate,
      overnightRate,
      referredByGarageId,
      referredByGarageName,
      pinHash,
      pinLookupHash,
      pinFastHash,
      createdAt: now,
      updatedAt: now,
    });

    // Return the readable PIN EXACTLY ONCE with the Arabic save-it warning.
    return c.json({
      success: true,
      pin: generatedPin,
      warning: 'صوّره الآن، لن يظهر مرة أخرى',
      requestId,
    });
  });

  // ── Public: check request status by phone ─────────────────────────
  app.get('/api/invite/status', async (c) => {
    const d1 = c.env.DB;
    if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const phone = normalizePhone(c.req.query('phone') || '');
    if (!phone) return c.json({ success: false, error: 'INVALID_PHONE' }, 400);
    const req = await findRequestByPhone(d1, phone);
    if (!req) return c.json({ success: false, error: 'NOT_FOUND' }, 404);
    return c.json({
      success: true,
      status: req.status,
      message: req.status === 'approved' ? 'تمت الموافقة — يمكنك تسجيل الدخول برقمك السري'
        : req.status === 'rejected' ? 'لم تتم الموافقة — تواصل مع الإدارة'
        : 'طلبك قيد المراجعة',
    });
  });

  // ── Garage-scoped: sender visibility ───────────────────────────────
  app.get('/api/invite/referrals', requireWorkerAuth, withErrorHandler(async (c) => {
    const user = c.get('user');
    if (user?.role !== 'garage') return c.json({ success: false, error: 'FORBIDDEN: Garage role required' }, 403);
    const garageId = user?.entityId || user?.garageId;
    if (!garageId) return c.json({ success: false, error: 'GARAGE_SCOPE_REQUIRED' }, 403);
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const { invitedCount, waitingFirstPurchase } = await countReferralsByGarage(c.env.DB, garageId);
    return c.json({ success: true, invitedCount, waitingFirstPurchase });
  }, 'Invite'));

  // ── Admin: list pending garage requests ────────────────────────────
  app.get('/api/admin/invite-requests', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const requests = await listPendingGarageRequests(c.env.DB, 200);
    return c.json({
      success: true,
      requests: requests.map((r) => ({
        id: r.id,
        name: r.name,
        phone: r.phone,
        hourlyRate: r.hourlyRate,
        overnightRate: r.overnightRate,
        referredByGarageName: r.referredByGarageName,
        createdAt: r.createdAt,
      })),
    });
  }), 'Invite'));

  // ── Admin: approve a garage request ────────────────────────────────
  app.post('/api/admin/invite-requests/:id/approve', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const d1 = c.env.DB;
    const requestId = validateId(c.req.param('id'), 'requestId', true);
    const req = await getGarageRequest(d1, requestId);
    if (!req) return c.json({ success: false, error: 'REQUEST_NOT_FOUND' }, 404);
    if (req.status !== 'pending') return c.json({ success: false, error: 'REQUEST_ALREADY_PROCESSED' }, 409);

    const body = await c.req.json().catch(() => ({} as Record<string, any>));
    const grantTrial = body.grantTrial === true;

    // Create the garage through the EXISTING createGarageDoor with admin session.
    // Pass an empty PIN — createGarageDoor's saveEntityPinD1 returns early on
    // empty PIN, so no PIN is saved by the door. We bind the stored hashes
    // afterwards.
    const now = Date.now();
    const outcome = await createGarageDoor(d1, {
      name: req.name,
      phone: req.phone,
      hourlyRate: req.hourlyRate,
      overnightRate: req.overnightRate,
      pin: '',
      pinFastSecret: getSessionTokenSecret(c.env),
      callerRole: 'admin',
      callerUid: c.get('user')?.uid || 'admin',
      callerName: c.get('user')?.displayName || 'الإدارة',
      delegateEntityId: null,
      referredByGarageId: req.referredByGarageId,
      referredByGarageName: req.referredByGarageName,
      idempotencyKey: `invite-approve:${requestId}`,
      requestFingerprint: `invite-approve:${requestId}:${now}`,
    });

    if (outcome.status === 'duplicate') {
      // Idempotent re-approve — the garage was already created.
    } else if (outcome.status !== 'created') {
      return c.json({ success: false, error: 'APPROVE_FAILED', detail: outcome.status }, 500);
    }

    const garageId = (outcome as any).resultData?.id || (outcome as any).id;

    // If trial credits requested, grant them via the existing trial-credit
    // path inside createGarageDoor. But createGarageDoor only grants trial
    // when isTrial=true, which is determined by callerRole==='admin' (line 99
    // of garageCreateWrites.ts: `const isTrial = args.callerRole === 'admin'`).
    // So trial credits are ALREADY granted by createGarageDoor for admin
    // callers. The grantTrial toggle controls whether the admin wants them:
    // if NOT requested, we zero out the credits.
    if (!grantTrial && garageId) {
      await d1.prepare('UPDATE garages SET credits = 0 WHERE id = ?').bind(garageId).run();
    }

    // Bind the stored PIN hashes. Check if the PIN's lookupHash is still
    // available (not taken by another entity, not retired). If a race
    // occurred (pin taken between submit and approve), skip the binding —
    // the admin uses the existing admin PIN reset path.
    let pinBound = false;
    const existingReservation = await firstRow(d1, 'SELECT entityType, entityId FROM pin_reservations WHERE id = ?', req.pinLookupHash);
    const retiredRow = await firstRow(d1, 'SELECT id FROM retired_pins WHERE id = ?', req.pinLookupHash);
    const pinConflict = (existingReservation && (existingReservation.entityType !== 'garages' || existingReservation.entityId !== garageId)) || retiredRow;

    if (!pinConflict && garageId) {
      // Write the stored hashes directly to private_pins and pin_reservations.
      // The hashes were computed at submit time using the SAME functions as
      // saveEntityPinD1 (hashPinWithUniqueSalt, computeLookupHash,
      // computePinFastHash), so the format is identical and the login path
      // reads them correctly.
      await d1.prepare(
        `INSERT INTO pin_reservations (id, lookupHash, entityType, entityId, updatedAt)
         VALUES (?, ?, 'garages', ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           lookupHash = excluded.lookupHash,
           entityType = excluded.entityType,
           entityId = excluded.entityId,
           updatedAt = excluded.updatedAt`
      ).bind(req.pinLookupHash, req.pinLookupHash, garageId, now).run();

      await d1.prepare(
        `INSERT INTO private_pins (id, pin, pinLookupHash, pinFastHash, entityType, entityId, updatedAt)
         VALUES (?, ?, ?, ?, 'garages', ?, ?)
         ON CONFLICT (id) DO UPDATE SET
           pin = excluded.pin,
           pinLookupHash = excluded.pinLookupHash,
           pinFastHash = excluded.pinFastHash,
           entityType = excluded.entityType,
           entityId = excluded.entityId,
           updatedAt = excluded.updatedAt`
      ).bind(garageId, req.pinHash, req.pinLookupHash, req.pinFastHash, garageId, now).run();

      pinBound = true;
    }

    // Mark the request as approved.
    await updateGarageRequestStatus(d1, requestId, 'approved', now);

    return c.json({
      success: true,
      garageId,
      pinBound,
      message: pinBound
        ? 'تمت الموافقة — تم ربط الرقم السري'
        : 'تمت الموافقة — عيّن رقمًا سريًا من لوحة الإدارة',
    });
  }), 'Invite'));

  // ── Admin: reject a garage request ─────────────────────────────────
  app.post('/api/admin/invite-requests/:id/reject', requireWorkerAuth, withErrorHandler(withAdmin(async (c: any) => {
    if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
    const requestId = validateId(c.req.param('id'), 'requestId', true);
    const req = await getGarageRequest(c.env.DB, requestId);
    if (!req) return c.json({ success: false, error: 'REQUEST_NOT_FOUND' }, 404);
    if (req.status !== 'pending') return c.json({ success: false, error: 'REQUEST_ALREADY_PROCESSED' }, 409);
    await updateGarageRequestStatus(c.env.DB, requestId, 'rejected', Date.now());
    // Rejected → phone freed for re-apply (no pending row for this phone).
    return c.json({ success: true });
  }), 'Invite'));
}
