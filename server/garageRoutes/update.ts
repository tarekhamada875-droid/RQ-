/**
 * Handler 2: Update Garage (POST /api/garages/update), including the
 * server-side 30-day rate-change cooldown and the transactional
 * trial package stamp on approval.
 *
 * Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
 * branch was deleted. D1 is the only backend.
 */

import type { WorkerApp } from '../cloudflareWorker';
import { withAdmin, withErrorHandler } from '../routes/combinators';
import { requireWorkerAuth } from '../sessionInfrastructure';
import { validateId, validateNumber } from '../validation';
import { normalizePhone } from '../pinCrypto';
import { updateGarageDoor } from '../db/writePort/garageUpdateWrites';
import type { ErrorLike } from '../errors';

export function registerGarageUpdate(app: WorkerApp): void {
// Handler 2: Update Garage (POST /api/garages/update)
app.post('/api/garages/update', requireWorkerAuth, withErrorHandler(withAdmin(async (c) => {
    const user = c.get('user');
    const body = await c.req.json().catch(() => ({}));
    const { id: rawId, ...data } = body || {};
    const id = validateId(rawId, 'garageId', true);

    const retiredUpdateFields = new Set([
      'billingModel', 'commissionPerVehicle', 'monthlySubscriptionFee', 'dailyCapacity', 'capacity', 'allowMonthlySubscribers',
      'activePackageName', 'packageName', 'balance', 'balanceExpiry', 'balanceDays', 'carsInside',
      'lastBalanceDeduction', 'lastPaidFriday', 'lastRechargeAmount', 'lastRechargeDate', 'lastRechargePackageName',
      'totalRechargedCars', 'referralBonusBalance', 'referralRewardClaimed', 'referralRewardAwardedAt',
      'creditBalance', 'credits'
    ]);
    const retiredUpdateField = Object.keys(data).find((field) => retiredUpdateFields.has(field) && data[field] !== undefined);
    if (retiredUpdateField) return c.json({ success: false, error: 'RETIRED_GARAGE_FIELD', field: retiredUpdateField }, 400);

    const updates: Record<string, any> = { updatedAt: new Date() };
    const allowedKeys = [
      'name', 'phone', 'hourlyRate', 'overnightRate',
      'status', 'isLocked', 'lockReason', 'isSuspended', 'isMaintenanceMode',
      'maintenanceMessage', 'assignedDelegateId',
      'hasMonthlySubscribers', 'checkInSound', 'checkOutSound', 'ownerName',
      'shimmerColor',
      'referredByGarageId', 'referredByGarageName', 'referrerId', 'referrerName', 'createdByDelegateId', 'createdByDelegateName'
    ];
    for (const key of allowedKeys) {
      if (key in data && data[key] !== undefined) {
        updates[key] = data[key];
      }
    }

    if (typeof updates.phone === 'string') {
      updates.phone = normalizePhone(updates.phone);
    }
    for (const key of ['hourlyRate', 'overnightRate'] as const) {
      if (key in updates && updates[key] !== undefined) {
        updates[key] = validateNumber(updates[key], key, { min: 0, max: 10000, required: false });
      }
    }

    // Firebase erasure PR 2 batch 4 (2026-12-08): the Firestore fallback
    // branch was deleted. D1 is the only backend.
    const d1 = c.env.DB;
    if (!d1) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);

    const isRateChangeRequest =
      ('hourlyRate' in updates && updates.hourlyRate !== undefined) ||
      ('overnightRate' in updates && updates.overnightRate !== undefined);

    const summaryAffectingFields = new Set(['isLocked', 'status', 'isTrial']);
    const outcome = await updateGarageDoor(d1, {
      garageId: id,
      updates,
      isRateChangeRequest,
      actorUid: user?.uid || null,
      markSummaryStale: Object.keys(updates).some((key) => summaryAffectingFields.has(key))
    });
    switch (outcome.status) {
      case 'not-found':
        throw new Error(`Document not found: garages/${id}`);
      case 'deletion-in-progress':
        throw new Error('GARAGE_DELETION_IN_PROGRESS');
      case 'cooldown-active': {
        const err = new Error('RATE_CHANGE_COOLDOWN_ACTIVE');
        (err as Error & ErrorLike).statusCode = 409;
        (err as Error & ErrorLike).daysRemaining = outcome.daysRemaining;
        (err as Error & ErrorLike).nextAllowedDate = outcome.nextAllowedDate;
        throw err;
      }
      case 'name-taken': {
        const err = new Error('GARAGE_NAME_TAKEN');
        (err as Error & ErrorLike).statusCode = 400;
        throw err;
      }
      case 'phone-taken': {
        const err = new Error('GARAGE_PHONE_TAKEN');
        (err as Error & ErrorLike).statusCode = 400;
        throw err;
      }
      case 'rate-required':
        return c.json({ success: false, error: 'GARAGE_RATE_REQUIRED' }, 400);
      case 'updated':
        return c.json({ success: true });
    }
  // withErrorHandler handles try/catch + RATE_CHANGE_COOLDOWN_ACTIVE (C3)
}), 'Garage'));
}
