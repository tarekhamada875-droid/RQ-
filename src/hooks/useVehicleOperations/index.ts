/**
 * useVehicleOperations — coordinator. Split from the original single
 * useVehicleOperations.ts (F1, pure moves, zero logic edits). One module per
 * cluster:
 *   - asyncLock.ts             module-level one-at-a-time operation lock
 *   - useTransactionLock.ts    the shared 3s-floor transaction lock
 *   - useVehicleOverlayState.ts overlay/loading state with the D6 rule
 *   - useKnownInsideVehicles.ts Worker-confirmed instant-lookup echo (perf plan 2026-12-01)
 * The three operation handlers stay here — they compose the clusters.
 */
import { useRef, useCallback, useMemo } from 'react';
import { Garage, Vehicle } from '../../types';
import { adminService, vehicleService } from '../../services';
import { soundManager } from '../../utils/sounds';
import { useServerTimeGetNow } from '../serverTimeContext';
import { generateIdempotencyKey } from '../../types/apiContracts';
import { safeDate } from '../../utils/dates';
import { getRawPlate, formatPlateNumber } from '../../utils/plates';
import { getCairoDateKey } from '../../domain/garage/businessDay';

import { withAsyncLock } from './asyncLock';
import { useTransactionLock } from './useTransactionLock';
import { useVehicleOverlayState } from './useVehicleOverlayState';
import { useKnownInsideVehicles } from './useKnownInsideVehicles';

interface UseVehicleOperationsProps {
  garage: Garage | null;
  setGarage: React.Dispatch<React.SetStateAction<Garage | null>>;
  isOnline: boolean;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  closeKeyboard: () => void;
}

export function useVehicleOperations({
  garage,
  setGarage,
  isOnline,
  showToast,
  closeKeyboard,
}: UseVehicleOperationsProps) {
  // AUDIT F-1 (2026-11-26): the hook no longer subscribes to the 60-second
  // server-time tick. Entry timestamps read getNow() at confirm time.
  // Previously `now` sat in confirmCheckOut's dependency array, so every tick
  // produced a new callback → a new memoized operations object → new context
  // values → a full re-render of the active dashboard (~1,440 wasted renders
  // per device per day while idle). The ticking clock remains only where it
  // is actually displayed: the checkout receipt's elapsed time.
  const getNow = useServerTimeGetNow();
  // The plate draft was moved to RegistrationCard local state. The draft no
  // longer lives in this hook (a context bucket), so every keystroke only
  // re-renders RegistrationCard, not the whole app.
  const overlay = useVehicleOverlayState();
  const { isTransactionLocked, acquireTransactionLock, releaseTransactionLock } = useTransactionLock(overlay.isLoading);
  // PERF (owner plan 2026-12-01): Worker-confirmed echo of inside vehicles,
  // so RegistrationCard can show the red checkout button on the keystroke
  // itself (zero debounce / zero network wait) with zero extra Firestore
  // reads. See useKnownInsideVehicles.ts for the full rationale.
  const { knownInside, markCheckedIn, markLeft, markUpdated } = useKnownInsideVehicles();

  const deletingVehicleRef = useRef<string | null>(null);

  // ── Retry-stable idempotency keys (wiring audit) ─────────────────────
  // Each mutating intent (check-in / check-out / delete) keeps its generated
  // idempotency key in a ref keyed by the intent's fingerprint. A retry of
  // the SAME intent (e.g. the user taps confirm again after a network
  // timeout) reuses the same key so the server can return the already-
  // committed result instead of creating a duplicate transaction. The key is
  // cleared on success, so a legitimate NEW operation of the same shape
  // (same plate re-entering later) always gets a fresh key. Same pattern as
  // garageCreationAttemptRef in useAdminAndGarageManagement.
  const checkinIntentKeyRef = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);
  const checkoutIntentKeyRef = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);
  const deleteIntentKeyRef = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);
  const typeChangeIntentKeyRef = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);

  // Check In
  // handleCheckIn takes plateValue as a parameter (the draft
  // no longer lives in this hook's state). Returns the formatted plate
  // string when the caller should restore it (on error), or null on
  // success / no-restore-needed.
  const handleCheckIn = useCallback(async (type: 'hourly' | 'overnight', plateValue: string): Promise<string | null> => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى إعادة المحاولة عند عودة النت.', 'error');
      return null;
    }
    if (!garage || !plateValue) return null;
    closeKeyboard();

    const raw = getRawPlate(plateValue);
    const formatted = formatPlateNumber(plateValue);

    // Owner bug report 2026-12-05 ("it does not register the first time"):
    // a tap swallowed by the 3s transaction lock used to return null — the
    // SAME value as success — so RegistrationCard cleared the plate and the
    // swallowed tap looked exactly like a completed check-in that never
    // reached the server. A swallowed tap must restore the plate instead
    // (the retryable-error contract), so the worker sees that nothing
    // happened and can simply tap again.
    if (isTransactionLocked()) return formatted;

    // Cache fix: removed client-side "already inside" check.
    // Pre-fix: vehicles.find(v => v.plateNumberRaw === raw) checked the
    // local vehicles array. But the persistent IDB cache serves stale
    // vehicle data from previous sessions on app reopen, causing false
    // "already inside" errors for cars that have since left. The server
    // already checks for duplicates and returns ALREADY_INSIDE — let it
    // be the source of truth.

    let isSubscriber = false;

    overlay.setIsLoading(true);
    overlay.setLoadingType(type);
    acquireTransactionLock();
    // The draft clear at submit moved to RegistrationCard — it owns the
    // draft now. UX (owner report 2026-11-12): it clears the draft at submit
    // START (before this await) and restores it when this returns a plate,
    // so the in-flight window can never flip the action area to the red
    // already-inside checkout button.

    if (garage.hasMonthlySubscribers) {
      try {
        const subData = await adminService.getSubscriberByPlateOnce(garage.id, raw);
        if (subData && subData.endDate) {
          const end = safeDate(subData.endDate);
          const today = new Date();
          today.setHours(0, 0, 0, 0);
          if (end.getTime() >= today.getTime()) {
            isSubscriber = true;
          }
        }
      } catch (e) {
        await releaseTransactionLock();
        overlay.setIsLoading(false);
        overlay.setLoadingType(null);
        showToast('تعذر التحقق من حالة الاشتراك. يرجى المحاولة مرة أخرى.', 'error');
        return formatted; // restore plate on error
      }
    }

    if (isSubscriber) {
      await releaseTransactionLock();
      overlay.setIsLoading(false);
      overlay.setLoadingType(null);
      overlay.setSubscriberWarningPlate(formatted);
      overlay.setShowSubscriberWarning(true);
      soundManager.play('error');
      return formatted; // restore plate so user sees what triggered the warning
    }

    // Keep the form pending until the Worker confirms the entry. The Worker
    // response contains the car count, daily count, and credit balance.

    try {
      // The key is stable per INTENT (garage + plate + type), not per
      // attempt. If the request fails ambiguously (network timeout), the
      // retry reuses this same key so the server can return the original
      // committed result instead of creating a duplicate transaction.
      const intentFingerprint = `${garage.id}:${raw}:${type}`;
      const reusedAttempt = checkinIntentKeyRef.current?.fingerprint === intentFingerprint
        ? checkinIntentKeyRef.current
        : null;
      const idempotencyKey = reusedAttempt?.idempotencyKey || generateIdempotencyKey('vehicle_checkin');
      checkinIntentKeyRef.current = { fingerprint: intentFingerprint, idempotencyKey };
      const res = await withAsyncLock(`checkin-${garage.id}-${raw}`, () =>
        vehicleService.checkInVehicle(garage.id, {
          plateNumber: formatted,
          plateNumberRaw: raw,
          type: type,
          garageId: garage.id,
          isSubscriber: isSubscriber
        }, idempotencyKey)
      );

      if (!res.success) {
        // 409-learn (owner DevTools find 2026-12-01): carry the Worker's
        // parsed response envelope (the ALREADY_INSIDE conflict body
        // includes the existing vehicle) on the thrown error so the
        // catch below can feed the instant-lookup echo.
        const failure = new Error(res.error) as Error & { envelope?: Record<string, unknown> };
        failure.envelope = (res as { envelope?: Record<string, unknown> }).envelope;
        throw failure;
      }

      const serverData = (res as any).data;

      const countPatch: Partial<Garage> = {};
      if (typeof serverData?.carsInside === 'number') countPatch.carsInside = serverData.carsInside;
      if (typeof serverData?.dailyCount === 'number') {
        countPatch.todayCount = serverData.dailyCount;
        countPatch.lastTransactionDate = typeof serverData.lastTransactionDate === 'string'
          ? serverData.lastTransactionDate
          : getCairoDateKey();
      }
      if (Object.keys(countPatch).length > 0) {
        (countPatch as any)._confirmedTransactionUntil = Date.now() + 2000;
        setGarage(prev => prev ? { ...prev, ...countPatch } : prev);
      }
      soundManager.play('checkIn');

      // PERF (owner plan 2026-12-01): record the Worker-confirmed vehicle in
      // the instant-lookup echo. The response payload is authoritative
      // (server entryTime / type / isSubscriber); the local fallback only
      // covers a Worker response that omits the vehicle object. This makes
      // the NEXT typing of this plate flip to the red checkout button on
      // the keystroke itself, with no read and no wait.
      const confirmedVehicle = (serverData as any)?.vehicle;
      if (confirmedVehicle?.plateNumberRaw || confirmedVehicle?.id) {
        markCheckedIn({
          id: confirmedVehicle.id ?? confirmedVehicle.plateNumberRaw,
          plateNumberRaw: confirmedVehicle.plateNumberRaw ?? raw,
          plateNumber: confirmedVehicle.plateNumber ?? formatted,
          entryTime: confirmedVehicle.entryTime ?? getNow(),
          type: confirmedVehicle.type ?? type,
          garageId: garage.id,
          status: 'inside',
          isSubscriber: confirmedVehicle.isSubscriber ?? isSubscriber,
        } as Vehicle);
      } else {
        markCheckedIn({
          id: raw,
          plateNumberRaw: raw,
          plateNumber: formatted,
          entryTime: getNow(),
          type,
          garageId: garage.id,
          status: 'inside',
          staffName: 'مدير الجراج',
          isSubscriber,
        } as Vehicle);
      }

      // Apply credits + arrows SIMULTANEOUSLY with the count change.
      // Pre-fix: a 600ms delay separated count change from credit update
      // to create a "staggered" effect. The user hated it — they want
      // everything to happen at once like a calculator: tap → done → next.
      // Also removed the 1800ms wait for arrows to finish —
      // the arrows play in the BACKGROUND while the user can already
      // type the next plate. They're decoration, not a blocker.
      if (typeof serverData?.credits === 'number') {
        setGarage(prev => prev ? {
          ...prev,
          credits: serverData.credits,
          _confirmedTransactionUntil: Date.now() + 2000,
        } : prev);
      }
      // Intent resolved — clear the ref so a later, genuinely NEW
      // operation of the same shape always gets a fresh idempotency key.
      if (checkinIntentKeyRef.current?.idempotencyKey === idempotencyKey) checkinIntentKeyRef.current = null;
      return null; // success — RegistrationCard clears the plate
    } catch (error: any) {
      if (error?.message === 'Operation already in progress') {
        return null;
      }

      let message = error?.message || '';
      if (message.startsWith('{') && message.endsWith('}')) {
        try {
          const detailed = JSON.parse(message);
          message = detailed.error || message;
        } catch {
          // Keep the original error message when the server detail is malformed.
        }
      }

      // On error, return formatted so RegistrationCard restores the plate.
      // Exception: "already inside" WITHOUT a conflict payload returns null
      // (clears the plate) because the user can't retry the same plate —
      // they need to type a new one. With a payload (409-learn, 2026-12-01),
      // the plate is KEPT: the echo learns the car is inside and the action
      // area flips to the red checkout button.
      if (message.includes('موجودة بالفعل بالداخل')) {
        showToast('هذه السيارة موجودة بالفعل بالداخل', 'error');
        // 409-learn (owner DevTools find 2026-12-01): the Worker's conflict
        // body carries the existing vehicle (it was already read for the
        // decision — zero extra reads). Feed the instant-lookup echo and
        // KEEP the typed plate: the restored draft flips the action area to
        // the red checkout button — instant on the next keystroke, and the
        // existing debounced server verification confirms it within ~250ms —
        // instead of dead-ending on a toast with an empty keyboard (the two
        // 409s the owner saw in DevTools). No payload (deploy skew / legacy
        // Worker) → keep the old clear-the-plate behavior unchanged.
        const conflictVehicle = (error as any)?.envelope?.vehicle as
          | { id?: string; plateNumberRaw?: string; plateNumber?: string; type?: string; entryTime?: string; isSubscriber?: boolean }
          | undefined;
        if (conflictVehicle?.plateNumberRaw || conflictVehicle?.id) {
          markCheckedIn({
            id: conflictVehicle.id ?? conflictVehicle.plateNumberRaw ?? raw,
            plateNumberRaw: conflictVehicle.plateNumberRaw ?? raw,
            plateNumber: conflictVehicle.plateNumber ?? formatted,
            entryTime: conflictVehicle.entryTime ?? getNow(),
            type: conflictVehicle.type === 'overnight' ? 'overnight' : type,
            garageId: garage.id,
            status: 'inside',
            isSubscriber: Boolean(conflictVehicle.isSubscriber),
          } as Vehicle);
          return formatted; // keep the plate — red checkout takes over
        }
        return null; // no payload — user needs to type a different plate (unchanged)
      } else if (message.includes('INSUFFICIENT_ELIGIBLE_CREDITS') || message.includes('INSUFFICIENT_PAID_CREDITS') || message.includes('رصيدك خلص')) {
        showToast('رصيدك خلص — يرجى شحن الرصيد قبل إدخال سيارات جديدة', 'error');
        return formatted;
      } else if (message.includes('permission') || message.includes('PERMISSION_DENIED') || message === 'UNAUTHORIZED') {
        showToast('انتهت الجلسة لعدم النشاط، يرجى تسجيل الدخول مجدداً', 'error');
        return formatted;
      } else if (message.includes('الحد اليومي') || message.includes('اشتراك') || message.includes('CAPACITY_LIMIT_REACHED') || message.includes('SUBSCRIPTION_EXPIRED')) {
        showToast(message, 'error');
        return formatted;
      } else {
        showToast(message || 'حدث خطأ أثناء إدخال السيارة، يرجى المحاولة مرة أخرى', 'error');
        return formatted;
      }
    } finally {
      // release the lock BEFORE setting isLoading false, so the UI
      // stays visibly disabled for the entire 3s minimum window.
      await releaseTransactionLock();
      overlay.setIsLoading(false);
      overlay.setLoadingType(null);
    }
  }, [isOnline, garage, setGarage, overlay.isLoading, closeKeyboard, showToast, isTransactionLocked, acquireTransactionLock, releaseTransactionLock, overlay.setIsLoading, overlay.setLoadingType, overlay.setSubscriberWarningPlate, overlay.setShowSubscriberWarning, markCheckedIn, getNow]);
  // The plate value is a parameter, not state — no plate dep.
  // (2026-11-23): vehicles/setVehicles removed from deps — the local
  // vehicles cache is gone.

  // Check Out
  // priceOverride (owner decision 2026-12-05): discount-only amount the
  // garage account substitutes for the computed cost; the Worker re-validates
  // it against the computed price and logs every override.
  // The vehicle is passed explicitly by the caller (owner bug report
  // 2026-12-10): reading overlay.selectedVehicle here raced against the
  // setSelectedVehicle(v) fired in the same tick by the receipt — the guard
  // saw the previous render's null and the first confirm tap silently did
  // nothing. Passing it as an argument makes the race impossible.
  const confirmCheckOut = useCallback(async (vehicle: Vehicle, priceOverride?: number) => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى إعادة المحاولة عند عودة النت.', 'error');
      return;
    }
    if (!garage || !vehicle || isTransactionLocked()) return;
    closeKeyboard();

    const vehicleToOut = vehicle;
    overlay.setIsLoading(true);
    overlay.setLoadingType('checkout');
    acquireTransactionLock();
    try {
      // Key stable per INTENT (garage + vehicle), reused on ambiguous
      // retries — see the check-in handler for the full rationale.
      const intentFingerprint = `${garage.id}:${vehicleToOut.id}`;
      const reusedAttempt = checkoutIntentKeyRef.current?.fingerprint === intentFingerprint
        ? checkoutIntentKeyRef.current
        : null;
      const idempotencyKey = reusedAttempt?.idempotencyKey || generateIdempotencyKey('vehicle_checkout');
      checkoutIntentKeyRef.current = { fingerprint: intentFingerprint, idempotencyKey };
      const res = await withAsyncLock(`checkout-${garage.id}-${vehicleToOut.id}`, () =>
        vehicleService.checkOutVehicle(
          garage.id,
          vehicleToOut.id,
          idempotencyKey,
          priceOverride
        )
      );

      if (!res.success) {
        throw new Error(res.error);
      }

      const serverGaragePatch: Partial<Garage> = {};
      if (typeof res.carsInside === 'number') serverGaragePatch.carsInside = res.carsInside;
      if (typeof res.totalVehiclesOut === 'number') serverGaragePatch.totalVehiclesOut = res.totalVehiclesOut;
      if (typeof res.todayRevenue === 'number') serverGaragePatch.todayRevenue = res.todayRevenue;
      if (typeof res.totalRevenue === 'number') serverGaragePatch.totalRevenue = res.totalRevenue;
      if (typeof res.todayCount === 'number') serverGaragePatch.todayCount = res.todayCount;
      if (typeof res.lastTransactionDate === 'string') serverGaragePatch.lastTransactionDate = res.lastTransactionDate;
      if (Object.keys(serverGaragePatch).length > 0) {
        (serverGaragePatch as any)._confirmedTransactionUntil = Date.now() + 2000;
        setGarage(prev => prev ? { ...prev, ...serverGaragePatch } : prev);
      }
      overlay.setSelectedVehicle(null);
      soundManager.play('checkOut');
      // PERF (owner plan 2026-12-01): the car left — drop it from the
      // instant-lookup echo so retyping the plate does not flash the red
      // checkout button for a car that is already outside.
      markLeft(vehicleToOut.id);
      // Intent resolved — clear the ref so a later checkout of a newly
      // re-entered vehicle always gets a fresh idempotency key.
      if (checkoutIntentKeyRef.current?.idempotencyKey === idempotencyKey) checkoutIntentKeyRef.current = null;
    } catch (error: any) {
      if (error?.message === 'Operation already in progress') {
        return;
      }

      let errMsg: string;
      let alreadyOutside = false;

      try {
        const message = error?.message || '';
        if (message.startsWith('{') && message.endsWith('}')) {
          const parsed = JSON.parse(message);
          const rawErr = parsed.error;
          if (rawErr === 'ALREADY_OUTSIDE') {
            alreadyOutside = true;
            errMsg = 'هذه السيارة تم تسجيل خروجها بالفعل (من جهاز آخر)';
          } else if (rawErr === 'VEHICLE_NOT_FOUND') {
            errMsg = 'لم يتم العثور على بيانات السيارة';
          } else if (rawErr === 'GARAGE_NOT_FOUND') {
            errMsg = 'لم يتم العثور على الجراج';
          } else if (rawErr === 'PRICE_OVERRIDE_INVALID') {
            // Server rejected the manual discount (owner decision 2026-12-06):
            // the receipt's own validation should catch this first — a miss
            // here means a stale receipt (price recomputed elsewhere).
            errMsg = 'السعر المعدل غير صالح، حاول مرة أخرى';
          } else {
            errMsg = rawErr || 'مشكلة في البيانات، حاول مرة أخرى';
          }
        } else {
          errMsg = message || 'حدث خطأ أثناء الخروج';
          // Current Worker conflict message for a cross-device checkout
          // (mapDomainErrorToStatus → 'تم تسجيل خروج هذه السيارة بالفعل').
          // Scoped to this exact phrase: 'تم تسجيل خروجك' (session revoked)
          // must NOT match — the car is still inside in that case.
          if (errMsg.includes('تم تسجيل خروج هذه السيارة')) alreadyOutside = true;
        }
      } catch {
        errMsg = error?.message || 'حدث خطأ أثناء الخروج';
      }

      showToast(errMsg, 'error');
      // 409-learn mirror (owner DevTools find 2026-12-01): the car left on
      // another device — drop the stale echo entry so retyping the plate
      // cannot flash the red checkout button again, and close the modal
      // (retrying checkout is pointless).
      if (alreadyOutside) {
        markLeft(vehicleToOut.id);
      }
      // on ambiguous/network errors, keep the receipt open so the user
      // can retry with the same context. Only close on definite business
      // failures (ALREADY_OUTSIDE, VEHICLE_NOT_FOUND, etc.) where retry is
      // pointless. The error classification above already extracts the
      // business error code — if we got a business error, close; if it's a
      // network/transport error, keep the receipt open.
      const isBusinessError = alreadyOutside || errMsg.includes('السعر المعدل غير صالح') || errMsg.includes('تم تسجيل خروجها') || errMsg.includes('لم يتم العثور') || errMsg.includes('مشكلة في البيانات');
      if (isBusinessError) {
        overlay.setSelectedVehicle(null);
      }
    } finally {
      // release the lock BEFORE setting isLoading false, so the UI
      // stays visibly disabled for the entire 3s minimum window.
      await releaseTransactionLock();
      overlay.setIsLoading(false);
      overlay.setLoadingType(null);
    }
  }, [isOnline, garage, overlay.isLoading, closeKeyboard, showToast, getNow, setGarage, isTransactionLocked, acquireTransactionLock, releaseTransactionLock, overlay.setSelectedVehicle, overlay.setIsLoading, overlay.setLoadingType, markLeft]);

  // Delete Vehicle — receipt-mode (mirrors check-in/check-out).
  //
  // The vehicle stays visible in the list (with the surrounding UI dimmed via
  // isLoading) until the Worker confirms the deletion. On success we apply the
  // patch locally and tag it with `_confirmedTransactionUntil` so a stale
  // Firestore snapshot can't resurrect the deleted vehicle for ~2s. On failure
  // nothing is mutated, so no rollback path is needed — the user just sees an
  // error toast and can retry.
  //
  // Delete is brought under the SAME transaction lock as check-in/check-out so
  // a delete can't overlap an in-flight check-in or check-out (previously the
  // `isTransactionLocked()` guard in those flows did not see delete as locked).
  // Same explicit-vehicle rule as confirmCheckOut (owner bug report
  // 2026-12-10) — no reliance on same-tick state updates.
  const handleDeleteVehicle = useCallback(async (vehicle: Vehicle) => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى إعادة المحاولة عند عودة النت.', 'error');
      return;
    }
    if (!garage || !vehicle) return;

    const entrantEntityId = garage.id;
    const entrantRole = 'garage';
    const isEntrant = vehicle.enteredByEntityId === entrantEntityId && vehicle.enteredByRole === entrantRole;
    if (!isEntrant) {
      showToast('يمكن فقط لمسجّل هذه السيارة حذفها', 'error');
      return;
    }

    if (isTransactionLocked() || deletingVehicleRef.current === vehicle.id) {
      return;
    }

    const vehicleToDelete = vehicle;
    const isInside = vehicleToDelete.status === 'inside';

    deletingVehicleRef.current = vehicleToDelete.id;
    // Owner bug report 2026-12-05: the success tone used to fire HERE, at
    // submit - BEFORE the server call - and the receipt closed in the same
    // breath. A delete that then failed had already played "success" and
    // looked finished, so workers trusted a save that never happened (their
    // words: "I hear the success tone even on the first time when it did
    // NOT register"). Now the receipt stays visibly busy (spinner on the
    // delete button) until the Worker confirms; the tone + dismissal happen
    // on the success path only, mirroring check-in's "keep the form pending
    // until the Worker confirms" rule. No duplicates are possible either
    // way - the retry reuses the same stable intent idempotency key.
    overlay.setIsLoading(true);
    overlay.setLoadingType('delete');
    acquireTransactionLock();
    showToast('جاري حذف اللوحة...', 'info');

    try {
      // Key stable per INTENT (garage + vehicle), reused on ambiguous
      // retries — see the check-in handler for the full rationale.
      const deleteIntentFingerprint = `${garage.id}:${vehicleToDelete.id}`;
      const reusedDeleteAttempt = deleteIntentKeyRef.current?.fingerprint === deleteIntentFingerprint
        ? deleteIntentKeyRef.current
        : null;
      const deleteIdempotencyKey = reusedDeleteAttempt?.idempotencyKey || generateIdempotencyKey('vehicle_delete');
      deleteIntentKeyRef.current = { fingerprint: deleteIntentFingerprint, idempotencyKey: deleteIdempotencyKey };
      const success = await vehicleService.deleteVehicle(
        garage.id,
        vehicleToDelete.id,
        deleteIdempotencyKey
      );

      if (!success) {
        throw new Error('DELETE returned false');
      }

      // Receipt-mode: apply the confirmed patch locally now that the Worker has
      // committed. The 2-second `_confirmedTransactionUntil` guard prevents a
      // stale Firestore snapshot from reverting the change before it catches up.
      if (isInside) {
        // Owner rule (2026-12-04): deletion NEVER returns the credit —
        // the Worker does not restore it either, so nothing to patch here.
        setGarage(prev => prev ? {
          ...prev,
          carsInside: Math.max(0, (prev.carsInside || 0) - 1),
          _confirmedTransactionUntil: Date.now() + 2000,
        } : prev);
      }
      // Worker confirmed - NOW dismiss the receipt and play the tone.
      overlay.setSelectedVehicle(null);
      soundManager.play('checkOut');
      showToast('اللوحة اتمسحت بنجاح', 'success');
      // PERF (owner plan 2026-12-01): a deleted inside car is gone — drop
      // it from the instant-lookup echo too.
      if (isInside) markLeft(vehicleToDelete.id);
      // Intent resolved — clear the ref so a later delete of another
      // vehicle always gets a fresh idempotency key.
      if (deleteIntentKeyRef.current?.idempotencyKey === deleteIdempotencyKey) deleteIntentKeyRef.current = null;
    } catch (err: any) {
      // VEHICLE_DELETE_WINDOW_EXPIRED is gone forever (Delete Anytime,
      // owner rule 2026-12-05) - the Worker can no longer return it.
      showToast('فشل في حذف السيارة، جرب تانى', 'error');
      // No rollback needed — nothing was mutated before the Worker confirmed.
      // The vehicle remains in the list and the user can retry.
    } finally {
      deletingVehicleRef.current = null;
      // Release the lock BEFORE clearing isLoading so the UI stays visibly
      // disabled for the entire 3s minimum window (matches check-in/check-out).
      await releaseTransactionLock();
      overlay.setIsLoading(false);
      overlay.setLoadingType(null);
    }
  }, [isOnline, garage, showToast, setGarage, isTransactionLocked, acquireTransactionLock, releaseTransactionLock, overlay.setSelectedVehicle, overlay.setIsLoading, overlay.setLoadingType, markLeft]);

  // Change Vehicle Type — receipt-mode (parked item #2, owner 2026-12-06).
  //
  // The entry type used to be frozen at check-in; the only correction was
  // delete + re-enter, which RESET the entry time and let the customer
  // underpay. This switches the tariff type while the Worker PRESERVES the
  // original entryTime. Same discipline as the other receipt actions: the
  // receipt stays visibly busy until the Worker confirms, the success tone
  // fires only on the confirmed path, and the intent key is retry-stable.
  // Same explicit-vehicle rule as confirmCheckOut (owner bug report
  // 2026-12-10) — no reliance on same-tick state updates.
  const handleChangeVehicleType = useCallback(async (vehicle: Vehicle, newType: 'hourly' | 'overnight') => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى إعادة المحاولة عند عودة النت.', 'error');
      return;
    }
    if (!garage || !vehicle) return;

    const vehicleToChange = vehicle;
    if (vehicleToChange.type === newType) return; // no-op

    // Same entrant rule as delete — the Worker enforces it too; this early
    // check just saves a doomed round trip.
    const isEntrant = vehicleToChange.enteredByEntityId === garage.id && vehicleToChange.enteredByRole === 'garage';
    if (!isEntrant) {
      showToast('يمكن فقط لمسجّل هذه السيارة تغيير نوعها', 'error');
      return;
    }

    if (isTransactionLocked() || deletingVehicleRef.current === vehicleToChange.id) {
      return;
    }

    deletingVehicleRef.current = vehicleToChange.id;
    overlay.setIsLoading(true);
    overlay.setLoadingType('changeType');
    acquireTransactionLock();
    showToast('جاري تغيير النوع...', 'info');

    try {
      const intentFingerprint = `${garage.id}:${vehicleToChange.id}:${newType}`;
      const reusedAttempt = typeChangeIntentKeyRef.current?.fingerprint === intentFingerprint
        ? typeChangeIntentKeyRef.current
        : null;
      const typeChangeIdempotencyKey = reusedAttempt?.idempotencyKey || generateIdempotencyKey('vehicle_type_change');
      typeChangeIntentKeyRef.current = { fingerprint: intentFingerprint, idempotencyKey: typeChangeIdempotencyKey };

      await vehicleService.changeVehicleType(
        garage.id,
        vehicleToChange.id,
        newType,
        typeChangeIdempotencyKey
      );

      // Worker confirmed — patch the receipt's vehicle so the price panel
      // recomputes at the new tariff (entryTime untouched), plus the echo.
      const patched = { ...vehicleToChange, type: newType };
      overlay.setSelectedVehicle(patched);
      markUpdated(vehicleToChange.id, { type: newType });
      soundManager.play('checkOut');
      showToast('تم تغيير النوع بنجاح', 'success');
      if (typeChangeIntentKeyRef.current?.idempotencyKey === typeChangeIdempotencyKey) typeChangeIntentKeyRef.current = null;
    } catch (err: any) {
      // Nothing was mutated client-side — the receipt keeps showing the
      // current tariff and the worker can retry immediately.
      showToast('فشل في تغيير النوع، جرب تاني', 'error');
    } finally {
      deletingVehicleRef.current = null;
      await releaseTransactionLock();
      overlay.setIsLoading(false);
      overlay.setLoadingType(null);
    }
  }, [isOnline, garage, showToast, isTransactionLocked, acquireTransactionLock, releaseTransactionLock, overlay.setSelectedVehicle, overlay.setIsLoading, overlay.setLoadingType, markUpdated]);

  // Memoize the return value. Context compares the value
  // prop by Object.is; a new object reference re-renders ALL consumers
  // regardless of inner callback stability. The navigationUi, garageData,
  // session memoizations are correct; this one was skipped
  // with bad justification. Now memoized with all values as deps.
  return useMemo(() => ({
    selectedVehicle: overlay.selectedVehicle,
    setSelectedVehicle: overlay.setSelectedVehicle,
    isLoading: overlay.isLoading,
    setIsLoading: overlay.setIsLoading,
    loadingType: overlay.loadingType,
    setLoadingType: overlay.setLoadingType,
    showSubscriberWarning: overlay.showSubscriberWarning,
    setShowSubscriberWarning: overlay.setShowSubscriberWarning,
    subscriberWarningPlate: overlay.subscriberWarningPlate,
    setSubscriberWarningPlate: overlay.setSubscriberWarningPlate,
    handleCheckIn,
    confirmCheckOut,
    handleDeleteVehicle,
    handleChangeVehicleType,
    knownInsideVehicles: knownInside,
  }), [
    overlay.selectedVehicle,
    overlay.setSelectedVehicle,
    overlay.isLoading,
    overlay.setIsLoading,
    overlay.loadingType,
    overlay.setLoadingType,
    overlay.showSubscriberWarning,
    overlay.setShowSubscriberWarning,
    overlay.subscriberWarningPlate,
    overlay.setSubscriberWarningPlate,
    handleCheckIn,
    confirmCheckOut,
    handleDeleteVehicle,
    handleChangeVehicleType,
    knownInside,
  ]);
}
