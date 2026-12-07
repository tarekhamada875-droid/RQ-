import type { WorkerApp } from './cloudflareWorker';
import { adminDb } from './firebaseAdmin';
import { resolveDataBackend } from './dataBackend';
import { addSubscriberDoor, renewSubscriberDoor, updateSubscriberDoor, deleteSubscriberDoor } from './db/writePort/subscriberWrites';
import { requireWorkerAuth } from './sessionInfrastructure';
import { validateId, validateDateRange, validatePlate, validateIdempotencyKey } from './validation';
import { mapDomainErrorToStatus } from './routes/helpers';
import { checkIdempotencyInTransaction, createRequestFingerprint, storeIdempotencyInTransaction } from './idempotency';
import { recordDomainEventInTransaction } from './events';
import { canManageGarageScopedData as decideGarageScope, canMutateGarageOwnedData } from './domain/authorization';
import { decideSubscriberAdd, decideSubscriberDelete, decideSubscriberRenew, decideSubscriberUpdate } from './domain/subscriberLifecycle';
import { debitSubscriberRenewal, materializeCreditLedgerEntry } from './domain/prepaidCreditLedger';
import { addRequestToCommand, subscriberDocumentToState, transitionToFirestoreUpdate, updateRequestToCommand } from './adapters/subscriberLifecycleAdapter';
import { writeMaintainedGarageDailyDelta } from './workerMaintenance';
import { lookupSubscriber } from './workerReadHelpers';
import { getCairoDateKey } from './projections';
import { addMoneyRounded } from './money';
import { emptyDailyReportAggregate } from './reportAggregate';

export function registerSubscriberRoutes(app: WorkerApp): void {
// 8. Subscriber Lifecycle Management (CF6)

// Route 1: POST /api/subscribers/add
app.post('/api/subscribers/add', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberData } = body;
    if (!garageId || !subscriberData || !adminDb) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const dates = validateDateRange(subscriberData.startDate, subscriberData.endDate);
    const { plateNumber, plateRaw } = validatePlate(subscriberData.plateNumberRaw || subscriberData.plateNumber);
    const { costUnits: _costUnits, id: _id, createdAt: _createdAt, plateNumber: _clientPlate, plateNumberRaw: _clientPlateRaw, ...subscriberFields } = subscriberData;
    const subscriberCollection = adminDb.collection(`garages/${validatedGarageId}/subscribers`);
    const garageRef = adminDb.collection('garages').doc(validatedGarageId);
    const subscriberId = `plate_${Buffer.from(plateRaw).toString('base64url')}`;
    const docRef = subscriberCollection.doc(subscriberId);
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberData: { ...subscriberFields, plateNumber, plateNumberRaw: plateRaw, ...dates } });
    let resultData: { id: string } = { id: subscriberId };

    if (resolveDataBackend(c.env) === 'd1') {
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const outcome = await addSubscriberDoor(c.env.DB, {
        garageId: validatedGarageId,
        subscriberId,
        subscriberFields,
        plateNumber,
        plateRaw,
        dates,
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey,
        requestFingerprint
      });
      if (outcome.status === 'duplicate') return c.json({ success: true, id: (outcome.cachedResult as any)?.id || subscriberId });
      if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
      return c.json({ success: true, id: outcome.id });
    }

    await adminDb.runTransaction(async (t: any) => {
      if (idempotencyKey) {
        const duplicate = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/subscribers/add', user?.uid, requestFingerprint);
        if (duplicate.isDuplicate) {
          resultData = duplicate.cachedResult || resultData;
          return;
        }
      }
      const existingSubscriber = await lookupSubscriber(subscriberCollection, { plateRaw, plateNumber }, (target) => t.get(target));
      if (existingSubscriber) {
        throw new Error('SUBSCRIBER_ALREADY_EXISTS');
      }
      // A4 (2026-11-30): adding a subscriber during an in-progress deletion
      // would orphan the new subscriber doc (and its event) after cleanup.
      const addGarageSnap = await t.get(garageRef);
      if (addGarageSnap.exists && !canMutateGarageOwnedData(addGarageSnap.data() || {})) {
        throw new Error('GARAGE_DELETION_IN_PROGRESS');
      }
      // Note: subscriber summary counters were retired in two steps — the
      // global subscriber_summary/global doc (4 writers, 0 readers, 2026-11-29)
      // and the per-garage active/expired/total counters (PR D, wiring audit:
      // 0 readers, UTC-instant math disagreed with the UI's Cairo-day status).
      // The subscribers UI classifies status itself from the subscriber docs.
      const decision = decideSubscriberAdd(null, addRequestToCommand(subscriberData, { plateNumber, plateRaw }, dates));
      if (decision.ok === false) throw new Error(decision.error);
      t.set(docRef, {
        ...subscriberFields,
        plateNumber,
        plateNumberRaw: plateRaw,
        ...dates,
        garageId: validatedGarageId,
        id: docRef.id,
        createdAt: new Date()
      });
      recordDomainEventInTransaction(t, adminDb, {
        garageId: validatedGarageId,
        aggregateType: 'subscriber',
        aggregateId: subscriberId,
        eventType: 'subscriber_created',
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey: idempotencyKey || undefined,
        payload: {
          plateNumber,
          plateNumberRaw: plateRaw,
          startDate: dates.startDate,
          endDate: dates.endDate
        }
      });
      if (idempotencyKey) {
        storeIdempotencyInTransaction(t, idempotencyKey, resultData, '/api/subscribers/add', user?.uid, requestFingerprint);
      }
    });

    return c.json({ success: true, id: resultData.id });
  } catch (e: any) {
    console.error('[Worker Subscribers] Error in add:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});

// Route 2: POST /api/subscribers/renew
app.post('/api/subscribers/renew', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberId, newDates } = body;
    if (!garageId || !subscriberId || !newDates || !adminDb) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const dates = validateDateRange(newDates.startDate, newDates.endDate);
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const subscriberRef = adminDb.collection(`garages/${validatedGarageId}/subscribers`).doc(validateId(subscriberId, 'subscriberId', true));
    const garageRef = adminDb.collection('garages').doc(validatedGarageId);
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberId, newDates: dates });
    let resultData: any = { success: true };

    if (resolveDataBackend(c.env) === 'd1') {
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      const outcome = await renewSubscriberDoor(c.env.DB, {
        garageId: validatedGarageId,
        subscriberId: validateId(subscriberId, 'subscriberId', true),
        dates,
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey,
        requestFingerprint
      });
      if (outcome.status === 'duplicate') return c.json((outcome.cachedResult as any) || { success: true });
      if (outcome.status === 'reuse-error') return c.json({ success: false, error: 'IDEMPOTENCY_KEY_REUSE' }, 500);
      if (outcome.status === 'no-op') return c.json({ success: true, credits: outcome.credits });
      return c.json(outcome.resultData);
    }

    await adminDb.runTransaction(async (t: any) => {
      if (idempotencyKey) {
        const duplicate = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/subscribers/renew', user?.uid, requestFingerprint);
        if (duplicate.isDuplicate) {
          resultData = duplicate.cachedResult || resultData;
          return;
        }
      }
      const garageSnap = await t.get(garageRef);
      // A4 (2026-11-30): renew debits credits and writes daily_stats + the
      // maintained summaries — none of that may happen mid-deletion.
      if (garageSnap.exists && !canMutateGarageOwnedData(garageSnap.data() || {})) {
        throw new Error('GARAGE_DELETION_IN_PROGRESS');
      }
      const currentSnap = await t.get(subscriberRef);
      if (!currentSnap.exists) throw new Error('SUBSCRIBER_NOT_FOUND');
      const currentState = subscriberDocumentToState(currentSnap.data() || {});
      const decision = decideSubscriberRenew(currentState, dates);
      if (decision.ok === false) throw new Error(decision.error);
      const garageData = garageSnap.exists ? (garageSnap.data() || {}) : {};
      const prepaidCreditsEnabled = garageData.billingModel === 'prepaid_credits' || typeof garageData.credits === 'number';

      // A retried renewal may arrive without an idempotency key. Once the requested
      // date range is already persisted, treat it as a no-op rather than debiting
      // the same renewal credits again (and overwriting the deterministic ledger ID).
      if (
        prepaidCreditsEnabled
        && currentState.startDate === dates.startDate
        && currentState.endDate === dates.endDate
      ) {
        resultData = {
          success: true,
          credits: Number(garageData.credits ?? 0),
        };
        return;
      }

      let creditDebit: any = null;
      if (prepaidCreditsEnabled) {
        const renewalKey = idempotencyKey || `subscriber-renewal:${subscriberId}:${dates.startDate}:${dates.endDate}`;
        const creditResult = debitSubscriberRenewal({
          balance: Number(garageData.credits ?? 0),
          amount: 1,
          garageId: validatedGarageId,
          actorUid: user?.uid || 'system',
          actorRole: callerRole,
          reason: 'monthly_subscriber_renewal',
          occurredAt: new Date().toISOString(),
          idempotencyKey: renewalKey,
        });
        if (creditResult.ok === false) throw new Error(creditResult.error);
        const materialized = materializeCreditLedgerEntry(creditResult.value.entry);
        if (materialized.ok === false) throw new Error(materialized.error);
        creditDebit = { ...creditResult.value, entry: materialized.value };
        t.set(adminDb.doc(`credit_ledger/${materialized.value.entryId}`), materialized.value);
        // Subscriber renewal = 1 credit (same as regular check-in).
        // This is SEPARATE from admin revenue (which is the credits the admin sold to the garage).
        // Audit fix (2026-11-21): cent-rounded accumulation on stored counters.
        const todayKey = getCairoDateKey(new Date());
        const isNewRevenueDay = garageData.lastTransactionDate !== todayKey;
        t.set(garageRef, {
          credits: creditDebit.balance,
          totalRevenue: addMoneyRounded(garageData.totalRevenue, creditDebit.entry.amount),
          todayRevenue: isNewRevenueDay ? creditDebit.entry.amount : addMoneyRounded(garageData.todayRevenue, creditDebit.entry.amount),
          lastTransactionDate: todayKey
        }, { merge: true });

        // Audit fix (2026-11-21): renewal income used to be written ONLY to
        // the garage doc — daily_stats, the maintained daily summary (what the
        // dashboard actually reads) and the event ledger all disagreed with
        // it, so reports contradicted each other after any renewal. All four
        // copies are now written in this transaction; the event payload below
        // carries creditAmount so the event-derived engines count it too.
        const dailyStatsRef = adminDb.doc(`garages/${validatedGarageId}/daily_stats/${todayKey}`);
        const dailyStatsSnap = await t.get(dailyStatsRef);
        if (!dailyStatsSnap.exists) {
          t.set(dailyStatsRef, {
            dateId: todayKey,
            count: 0,
            revenue: creditDebit.entry.amount,
            reportAggregateVersion: 1,
            report: emptyDailyReportAggregate(),
            createdAt: new Date()
          });
        } else {
          const dailyStatsData = dailyStatsSnap.data() || {};
          t.set(dailyStatsRef, {
            revenue: addMoneyRounded(dailyStatsData.revenue, creditDebit.entry.amount)
          }, { merge: true });
        }
        writeMaintainedGarageDailyDelta(t, validatedGarageId, todayKey, { todayRevenue: creditDebit.entry.amount });
      }
      t.update(subscriberRef, {
        startDate: decision.value.state?.startDate,
        endDate: decision.value.state?.endDate
      });
      recordDomainEventInTransaction(t, adminDb, {
        garageId: validatedGarageId,
        aggregateType: 'subscriber',
        aggregateId: subscriberId,
        eventType: 'subscriber_renewed',
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey: idempotencyKey || undefined,
        payload: {
          startDate: dates.startDate,
          endDate: dates.endDate,
          ...(creditDebit ? {
            creditAmount: creditDebit.entry.amount,
            creditLedgerEntryId: creditDebit.entry.entryId,
            cost: creditDebit.entry.amount,
          } : {})
        }
      });
      resultData = {
        success: true,
        ...(creditDebit ? {
          credits: creditDebit.balance,
          creditDebit: {
            amount: creditDebit.entry.amount,
            ledgerEntryId: creditDebit.entry.entryId,
          },
        } : {}),
      };
      if (idempotencyKey) {
        storeIdempotencyInTransaction(t, idempotencyKey, resultData, '/api/subscribers/renew', user?.uid, requestFingerprint);
      }
    });
    return c.json(resultData);
  } catch (e: any) {
    console.error('[Worker Subscribers] Error in renew:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});

// Route 3: POST /api/subscribers/update
app.post('/api/subscribers/update', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberId } = body;
    const subscriberData = body.subscriberData || body.updates || {};
    if (!garageId || !subscriberId || !subscriberData || !adminDb) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const subscriberRef = adminDb.collection(`garages/${validatedGarageId}/subscribers`).doc(validateId(subscriberId, 'subscriberId', true));
    const updateGarageRef = adminDb.collection('garages').doc(validatedGarageId);
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberId, subscriberData });

    if (resolveDataBackend(c.env) === 'd1') {
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      await updateSubscriberDoor(c.env.DB, {
        garageId: validatedGarageId,
        subscriberId: validateId(subscriberId, 'subscriberId', true),
        subscriberData,
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey,
        requestFingerprint
      });
      return c.json({ success: true });
    }

    await adminDb.runTransaction(async (t: any) => {
      if (idempotencyKey) {
        const duplicate = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/subscribers/update', user?.uid, requestFingerprint);
        if (duplicate.isDuplicate) return;
      }
      const currentSnap = await t.get(subscriberRef);
      if (!currentSnap.exists) throw new Error('SUBSCRIBER_NOT_FOUND');
      // A4 (2026-11-30): subscriber updates during an in-progress deletion
      // would orphan the updated doc and its event after cleanup.
      const updateGarageSnap = await t.get(updateGarageRef);
      if (updateGarageSnap.exists && !canMutateGarageOwnedData(updateGarageSnap.data() || {})) {
        throw new Error('GARAGE_DELETION_IN_PROGRESS');
      }
      const currentData = currentSnap.data() || {};
      if (subscriberData.plateNumber !== undefined || subscriberData.plateNumberRaw !== undefined) {
        const requestedPlate = validatePlate(subscriberData.plateNumberRaw || subscriberData.plateNumber);
        const currentPlate = validatePlate(currentData.plateNumberRaw || currentData.plateNumber);
        if (requestedPlate.plateRaw !== currentPlate.plateRaw) {
          throw new Error('SUBSCRIBER_PLATE_IMMUTABLE');
        }
      }
      // Dates are immutable on the update path. Extending a subscription
      // requires the /renew endpoint (which debits 1 credit). This closes
      // the free-renewal loophole where editing endDate forward bypassed
      // the renewal fee. Only the renew route may move startDate/endDate.
      if (
        (subscriberData.startDate !== undefined && subscriberData.startDate !== currentData.startDate) ||
        (subscriberData.endDate !== undefined && subscriberData.endDate !== currentData.endDate)
      ) {
        throw new Error('SUBSCRIBER_DATES_IMMUTABLE');
      }
      const mergedData = { ...currentData, ...subscriberData };
      const dates = validateDateRange(mergedData.startDate, mergedData.endDate);
      const currentState = subscriberDocumentToState(currentData);
      const decision = decideSubscriberUpdate(currentState, updateRequestToCommand(mergedData, currentState, dates));
      if (decision.ok === false) throw new Error(decision.error);
      t.update(subscriberRef, transitionToFirestoreUpdate(decision.value));
      recordDomainEventInTransaction(t, adminDb, {
        garageId: validatedGarageId,
        aggregateType: 'subscriber',
        aggregateId: subscriberId,
        eventType: 'subscriber_updated',
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey: idempotencyKey || undefined,
        payload: {
          startDate: dates.startDate,
          endDate: dates.endDate
        }
      });
      if (idempotencyKey) {
        storeIdempotencyInTransaction(t, idempotencyKey, { success: true }, '/api/subscribers/update', user?.uid, requestFingerprint);
      }
    });
    return c.json({ success: true });
  } catch (e: any) {
    console.error('[Worker Subscribers] Error in update:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});

// Route 4: POST /api/subscribers/delete
app.post('/api/subscribers/delete', requireWorkerAuth, async (c) => {
  try {
    const user = c.get('user');
    const callerRole = user?.role || 'garage';
    const body = await c.req.json().catch(() => ({}));
    const { garageId, subscriberId } = body;
    if (!garageId || !subscriberId || !adminDb) {
      return c.json({ success: false, error: 'INVALID_REQUEST' }, 400);
    }
    const validatedGarageId = validateId(garageId, 'garageId', true);
    if (!decideGarageScope(user, validatedGarageId)) {
      return c.json({ success: false, error: 'FORBIDDEN: Cannot manage subscribers for this garage' }, 403);
    }
    const idempotencyKey = validateIdempotencyKey(body.idempotencyKey || c.req.header('x-idempotency-key') || c.req.header('idempotency-key'));
    const subscriberRef = adminDb.collection(`garages/${validatedGarageId}/subscribers`).doc(validateId(subscriberId, 'subscriberId', true));
    const deleteGarageRef = adminDb.collection('garages').doc(validatedGarageId);
    const requestFingerprint = createRequestFingerprint({ garageId: validatedGarageId, subscriberId });

    if (resolveDataBackend(c.env) === 'd1') {
      if (!c.env.DB) return c.json({ success: false, error: 'D1_NOT_CONFIGURED' }, 500);
      await deleteSubscriberDoor(c.env.DB, {
        garageId: validatedGarageId,
        subscriberId: validateId(subscriberId, 'subscriberId', true),
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey,
        requestFingerprint
      });
      return c.json({ success: true });
    }

    await adminDb.runTransaction(async (t: any) => {
      if (idempotencyKey) {
        const duplicate = await checkIdempotencyInTransaction(t, idempotencyKey, '/api/subscribers/delete', user?.uid, requestFingerprint);
        if (duplicate.isDuplicate) return;
      }
      const currentSnap = await t.get(subscriberRef);
      if (!currentSnap.exists) throw new Error('SUBSCRIBER_NOT_FOUND');
      // A4 (2026-11-30): subscriber deletes during an in-progress deletion
      // would write a deletion event after cleanup has swept the events.
      const deleteGarageSnap = await t.get(deleteGarageRef);
      if (deleteGarageSnap.exists && !canMutateGarageOwnedData(deleteGarageSnap.data() || {})) {
        throw new Error('GARAGE_DELETION_IN_PROGRESS');
      }
      const currentData = currentSnap.data() || {};
      const decision = decideSubscriberDelete(subscriberDocumentToState(currentData));
      if (decision.ok === false) throw new Error(decision.error);
      t.delete(subscriberRef);
      recordDomainEventInTransaction(t, adminDb, {
        garageId: validatedGarageId,
        aggregateType: 'subscriber',
        aggregateId: subscriberId,
        eventType: 'subscriber_deleted',
        actorUid: user?.uid || 'system',
        actorRole: callerRole,
        idempotencyKey: idempotencyKey || undefined,
        payload: {}
      });
      if (idempotencyKey) {
        storeIdempotencyInTransaction(t, idempotencyKey, { success: true }, '/api/subscribers/delete', user?.uid, requestFingerprint);
      }
    });
    return c.json({ success: true });
  } catch (e: any) {
    console.error('[Worker Subscribers] Error in delete:', e);
    const { statusCode, message } = mapDomainErrorToStatus(e);
    return c.json({ success: false, error: message }, statusCode as any);
  }
});

}
