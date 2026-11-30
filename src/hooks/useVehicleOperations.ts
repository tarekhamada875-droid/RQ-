import { useState, useRef, useCallback, useMemo } from 'react';
import { Vehicle, Garage } from '../types';
import { adminService, vehicleService } from '../services';
import { soundManager } from '../utils/sounds';
import { useServerTimeGetNow } from './serverTimeContext';
import { generateIdempotencyKey } from '../types/apiContracts';
import { calculateCost } from '../utils/cost';
import { safeDate } from '../utils/dates';
import { getRawPlate, formatPlateNumber } from '../utils/plates';
import { getCairoDateKey } from '../domain/garage/businessDay';

const pendingOperations = new Set<string>();
function withAsyncLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (pendingOperations.has(key)) {
    return Promise.reject(new Error('Operation already in progress'));
  }
  pendingOperations.add(key);
  return fn().finally(() => {
    pendingOperations.delete(key);
  });
}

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
  // server-time tick. confirmCheckOut needs the corrected time only when it
  // RUNS (for the cost calculation), so it reads getNow() at confirm time.
  // Previously `now` sat in confirmCheckOut's dependency array, so every tick
  // produced a new callback → a new memoized operations object → new context
  // values → a full re-render of the active dashboard (~1,440 wasted renders
  // per device per day while idle). The ticking clock remains only where it
  // is actually displayed: CheckOutModal's elapsed time.
  const getNow = useServerTimeGetNow();
  // PR-U: newPlateNumber state removed — moved to RegistrationCard local state.
  // The draft no longer lives in this hook (a context bucket), so every
  // keystroke only re-renders RegistrationCard, not the whole app.
  const [selectedVehicle, setSelectedVehicle] = useState<Vehicle | null>(null);
  const [showCheckOutModal, _setShowCheckOutModal] = useState<boolean>(false);

  // Audit D6 (Phase 7, 2026-11-06): close all overlays before opening a
  // new one. Previously, 4 independent booleans could be true simultaneously,
  // causing two modals to render on top of each other. Now each setter
  // closes all others first — "two modals open" becomes impossible.
  const closeAllOverlays = () => {
    _setShowCheckOutModal(false);
    setShowSubscriberWarning(false);
  };
  const setShowCheckOutModal = (val: boolean) => {
    if (val) closeAllOverlays();
    _setShowCheckOutModal(val);
  };
  const setShowSubscriberWarning = (val: boolean) => {
    if (val) closeAllOverlays();
    _setShowSubscriberWarning(val);
  };
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadingType, setLoadingType] = useState<'hourly' | 'overnight' | 'checkout' | 'delete' | 'general' | null>(null);

  const [showSubscriberWarning, _setShowSubscriberWarning] = useState<boolean>(false);
  const [subscriberWarningPlate, setSubscriberWarningPlate] = useState<string>('');

  const deletingVehicleRef = useRef<string | null>(null);

  // ── PR D (wiring audit): retry-stable idempotency keys ─────────────────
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

  // ── Transaction lock (Manus reliability model) ──────────────────────────
  // A shared, per-garage transaction lock that prevents overlapping check-in
  // and check-out. The lock has a 3-second minimum floor from submission —
  // even if the Worker responds instantly, controls stay disabled (isLoading
  // stays true) until the feedback animation has had time to complete. A slow
  // request extends the lock; the timer does NOT cancel or expire the request.
  //
  // IMPORTANT: isLoading must stay true for the ENTIRE lock window, not just
  // the request. The finally block must release the lock BEFORE setting
  // isLoading false, so the UI stays visibly disabled until the 3s floor ends.
  const MIN_LOCK_MS = 3000;
  const transactionLockUntilRef = useRef<number>(0);

  /** Returns true if a transaction is currently locked (in-flight or within
   *  the minimum feedback window). Checked synchronously by both check-in
   *  and check-out guards. */
  const isTransactionLocked = useCallback(() => {
    return Date.now() < transactionLockUntilRef.current || isLoading;
  }, [isLoading]);

  /** Acquires the lock. Called at the start of check-in / check-out / delete.
   *  Sets the minimum floor; the request itself may extend it. */
  const acquireTransactionLock = useCallback(() => {
    transactionLockUntilRef.current = Date.now() + MIN_LOCK_MS;
  }, []);

  /** Releases the lock, but not before the minimum floor has elapsed. Resolves
   *  immediately if the floor has passed, otherwise waits the remainder.
   *  MUST be awaited BEFORE setting isLoading false, so the UI stays visibly
   *  disabled for the entire 3s window. */
  const releaseTransactionLock = useCallback(async () => {
    const remaining = transactionLockUntilRef.current - Date.now();
    if (remaining > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, remaining));
    }
    transactionLockUntilRef.current = 0;
  }, []);

  // Check In
  // PR-U: handleCheckIn now takes plateValue as a parameter (the draft
  // no longer lives in this hook's state). Returns the formatted plate
  // string when the caller should restore it (on error), or null on
  // success / no-restore-needed.
  const handleCheckIn = useCallback(async (type: 'hourly' | 'overnight', plateValue: string): Promise<string | null> => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى إعادة المحاولة عند عودة النت.', 'error');
      return null;
    }
    if (!garage || !plateValue || isTransactionLocked()) return null;
    closeKeyboard();

    const raw = getRawPlate(plateValue);
    const formatted = formatPlateNumber(plateValue);


    // PR-E cache fix: removed client-side "already inside" check.
    // Pre-fix: vehicles.find(v => v.plateNumberRaw === raw) checked the
    // local vehicles array. But PR-E's persistent IDB cache serves stale
    // vehicle data from previous sessions on app reopen, causing false
    // "already inside" errors for cars that have since left. The server
    // already checks for duplicates and returns ALREADY_INSIDE — let it
    // be the source of truth.
    //
    // Recent-exit warning removed (2026-11-15, owner decision): the popup
    // that warned about quick re-entries was removed because it required
    // an always-on Firestore listener (subscribeToTodayTransactions) that
    // cost ~50 reads/garage/day. The server-side VEHICLE_ALREADY_INSIDE
    // check still catches real duplicates.

    let isSubscriber = false;

    setIsLoading(true);
    setLoadingType(type);
    acquireTransactionLock();
    // PR-U: setNewPlateNumber('') removed — RegistrationCard owns the draft
    // now. UX (owner report 2026-11-12): it clears the draft at submit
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
        setIsLoading(false);
        setLoadingType(null);
        showToast('تعذر التحقق من حالة الاشتراك. يرجى المحاولة مرة أخرى.', 'error');
        return formatted; // PR-U: restore plate on error
      }
    }

    if (isSubscriber) {
      await releaseTransactionLock();
      setIsLoading(false);
      setLoadingType(null);
      setSubscriberWarningPlate(formatted);
      setShowSubscriberWarning(true);
      soundManager.play('error');
      return formatted; // PR-U: restore plate so user sees what triggered the warning
    }

    // Keep the form pending until the Worker confirms the entry. The Worker
    // response contains the car count, daily count, and credit balance.
    // READS (PR2 2026-11-23): the optimistic `setVehicles(...)` cache insert
    // was removed — nothing consumes a local vehicles cache anymore (the
    // list is retired and RegistrationCard looks up plates server-side),
    // so there is nothing to optimistically update here.

    try {
      // PR D: the key is stable per INTENT (garage + plate + type), not per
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
          staffId: null,
          staffName: 'مدير الجراج',
          isSubscriber: isSubscriber
        }, idempotencyKey)
      );

      if (!res.success) {
        throw new Error(res.error);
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

      // Apply credits + arrows SIMULTANEOUSLY with the count change.
      // Pre-fix: a 600ms delay separated count change from credit update
      // to create a "staggered" effect. The user hated it — they want
      // everything to happen at once like a calculator: tap → done → next.
      // Also removed the 1800ms wait for arrows to finish (PR #695) —
      // the arrows play in the BACKGROUND while the user can already
      // type the next plate. They're decoration, not a blocker.
      if (typeof serverData?.credits === 'number') {
        setGarage(prev => prev ? {
          ...prev,
          credits: serverData.credits,
          _confirmedTransactionUntil: Date.now() + 2000,
        } : prev);
      }
      // PR D: intent resolved — clear the ref so a later, genuinely NEW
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

      // PR-U: on error, return formatted so RegistrationCard restores the plate.
      // Exception: "already inside" returns null (clears the plate) because
      // the user can't retry the same plate — they need to type a new one.
      if (
        message === 'ALREADY_INSIDE' ||
        message === 'VEHICLE_ALREADY_INSIDE' ||
        message.includes('مسجلة بالفعل') ||
        message.includes('موجودة بالفعل بالداخل') ||
        message.includes('conflicts with the current state')
      ) {
        showToast('هذه السيارة موجودة بالفعل بالداخل', 'error');
        return null; // clear the plate — user needs to type a different one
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
      setIsLoading(false);
      setLoadingType(null);
    }
  }, [isOnline, garage, setGarage, isLoading, closeKeyboard, showToast, isTransactionLocked, acquireTransactionLock, releaseTransactionLock]);
  // PR-U: removed newPlateNumber from deps — it's now a parameter, not state.
  // PR2 (2026-11-23): vehicles/setVehicles removed from deps — the local
  // vehicles cache is gone.

  // Check Out
  const confirmCheckOut = useCallback(async () => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى إعادة المحاولة عند عودة النت.', 'error');
      return;
    }
    if (!garage || !selectedVehicle || isTransactionLocked()) return;
    closeKeyboard();

    const vehicleToOut = selectedVehicle;
    const cost = calculateCost(vehicleToOut, garage, getNow());
    setIsLoading(true);
    setLoadingType('checkout');
    acquireTransactionLock();
    try {
      // PR D: key stable per INTENT (garage + vehicle), reused on ambiguous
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
          cost,
          'مدير الجراج',
          undefined,
          idempotencyKey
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
      setShowCheckOutModal(false);
      setSelectedVehicle(null);
      // PR-U: setNewPlateNumber('') removed — RegistrationCard owns the draft.
      soundManager.play('checkOut');
      // PR D: intent resolved — clear the ref so a later checkout of a newly
      // re-entered vehicle always gets a fresh idempotency key.
      if (checkoutIntentKeyRef.current?.idempotencyKey === idempotencyKey) checkoutIntentKeyRef.current = null;
    } catch (error: any) {
      if (error?.message === 'Operation already in progress') {
        return;
      }
      
      let errMsg: string;
      
      try {
        const message = error?.message || '';
        if (message.startsWith('{') && message.endsWith('}')) {
          const parsed = JSON.parse(message);
          const rawErr = parsed.error;
          if (rawErr === 'ALREADY_OUTSIDE') {
            errMsg = 'هذه السيارة تم تسجيل خروجها بالفعل (من جهاز آخر)';
          } else if (rawErr === 'VEHICLE_NOT_FOUND') {
            errMsg = 'لم يتم العثور على بيانات السيارة';
          } else if (rawErr === 'GARAGE_NOT_FOUND') {
            errMsg = 'لم يتم العثور على الجراج';
          } else {
            errMsg = rawErr || 'مشكلة في البيانات، حاول مرة أخرى';
          }
        } else {
          errMsg = message || 'حدث خطأ أثناء الخروج';
        }
      } catch {
        errMsg = error?.message || 'حدث خطأ أثناء الخروج';
      }
      
      showToast(errMsg, 'error');
      // on ambiguous/network errors, keep the modal open so the user
      // can retry with the same context. Only close on definite business
      // failures (ALREADY_OUTSIDE, VEHICLE_NOT_FOUND, etc.) where retry is
      // pointless. The error classification above already extracts the
      // business error code — if we got a business error, close; if it's a
      // network/transport error, keep the modal open.
      const isBusinessError = errMsg.includes('تم تسجيل خروجها') || errMsg.includes('لم يتم العثور') || errMsg.includes('مشكلة في البيانات');
      if (isBusinessError) {
        setShowCheckOutModal(false);
        setSelectedVehicle(null);
        // PR-U: setNewPlateNumber('') removed — RegistrationCard owns the draft.
      }
    } finally {
      // release the lock BEFORE setting isLoading false, so the UI
      // stays visibly disabled for the entire 3s minimum window.
      await releaseTransactionLock();
      setIsLoading(false);
      setLoadingType(null);
    }
  }, [isOnline, garage, selectedVehicle, isLoading, closeKeyboard, showToast, getNow, setGarage, isTransactionLocked, acquireTransactionLock, releaseTransactionLock]);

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
  const handleDeleteVehicle = useCallback(async () => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى إعادة المحاولة عند عودة النت.', 'error');
      return;
    }
    if (!garage || !selectedVehicle) return;

    const entrantEntityId = garage.id;
    const entrantRole = 'garage';
    const isEntrant = selectedVehicle.enteredByEntityId === entrantEntityId && selectedVehicle.enteredByRole === entrantRole;
    if (!isEntrant) {
      showToast('يمكن فقط لمسجّل هذه السيارة حذفها', 'error');
      return;
    }

    const todayYMD = getCairoDateKey();
    if (garage.lastDeletionDate === todayYMD && (garage.dailyDeletionCount ?? 0) >= 3) {
      showToast('وصلت للحد الأقصى للحذف اليوم (3 مرات)', 'error');
      return;
    }

    if (isTransactionLocked() || deletingVehicleRef.current === selectedVehicle.id) {
      return;
    }

    const vehicleToDelete = selectedVehicle;
    const isInside = vehicleToDelete.status === 'inside';

    deletingVehicleRef.current = vehicleToDelete.id;
    soundManager.play('checkOut');
    // Close the checkout modal immediately on submit (same as check-in pattern).
    // The busy/locked state provides the feedback that the operation is in-flight.
    setShowCheckOutModal(false);
    setSelectedVehicle(null);
    // PR-U: setNewPlateNumber('') removed — RegistrationCard owns the draft.
    setIsLoading(true);
    setLoadingType('delete');
    acquireTransactionLock();
    showToast('جاري حذف اللوحة...', 'info');

    try {
      // PR D: key stable per INTENT (garage + vehicle), reused on ambiguous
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
        todayYMD,
        'مدير الجراج',
        undefined,
        deleteIdempotencyKey
      );

      if (!success) {
        throw new Error('DELETE returned false');
      }

      // Receipt-mode: apply the confirmed patch locally now that the Worker has
      // committed. The 2-second `_confirmedTransactionUntil` guard prevents a
      // stale Firestore snapshot from reverting the change before it catches up.
      if (isInside) {
        // Credit refund: the Worker restores 1 credit on authorized vehicle
        // deletion. Without this optimistic update, the stale-snapshot guard
        // in useGarageSync.ts preserves the OLD credits value (pre-delete),
        // so the user never sees the credit go back up. By optimistically
        // adding the refund here, the guard preserves the CORRECT value.
        const creditRefundAmount = (vehicleToDelete as any)?.creditDebit?.amount ?? 0;
        setGarage(prev => prev ? {
          ...prev,
          carsInside: Math.max(0, (prev.carsInside || 0) - 1),
          ...(creditRefundAmount > 0 && typeof prev.credits === 'number'
            ? { credits: prev.credits + creditRefundAmount }
            : {}),
          _confirmedTransactionUntil: Date.now() + 2000,
        } : prev);
      }
      showToast('اللوحة اتمسحت بنجاح', 'success');
      // PR D: intent resolved — clear the ref so a later delete of another
      // vehicle always gets a fresh idempotency key.
      if (deleteIntentKeyRef.current?.idempotencyKey === deleteIdempotencyKey) deleteIntentKeyRef.current = null;
    } catch (err: any) {
      if (err?.message === 'reached_daily_deletion_limit' || err?.message?.includes('reached_daily_deletion_limit')) {
        showToast('وصلت للحد الأقصى للحذف اليوم (3 مرات)', 'error');
      } else {
        showToast('فشل في حذف السيارة، جرب تانى', 'error');
      }
      // No rollback needed — nothing was mutated before the Worker confirmed.
      // The vehicle remains in the list and the user can retry.
    } finally {
      deletingVehicleRef.current = null;
      // Release the lock BEFORE clearing isLoading so the UI stays visibly
      // disabled for the entire 3s minimum window (matches check-in/check-out).
      await releaseTransactionLock();
      setIsLoading(false);
      setLoadingType(null);
    }
  }, [isOnline, garage, selectedVehicle, showToast, setGarage, isTransactionLocked, acquireTransactionLock, releaseTransactionLock]);

  // PR-H2: memoize the return value. Previously exempted in PR-H with
  // incorrect React logic ("useCallback handlers are stable so consumers
  // don't re-render"). That's wrong — React.Context compares the value
  // prop by Object.is; a new object reference re-renders ALL consumers
  // regardless of inner callback stability. The 3 PR-H memoizations
  // (navigationUi, garageData, session) were correct; this one was skipped
  // with bad justification. Now memoized with all 24 values as deps.
  // PR-U: newPlateNumber/setNewPlateNumber removed — moved to RegistrationCard.
  return useMemo(() => ({
    selectedVehicle,
    setSelectedVehicle,
    showCheckOutModal,
    setShowCheckOutModal,
    isLoading,
    setIsLoading,
    loadingType,
    setLoadingType,
    showSubscriberWarning,
    setShowSubscriberWarning,
    subscriberWarningPlate,
    setSubscriberWarningPlate,
    handleCheckIn,
    confirmCheckOut,
    handleDeleteVehicle,
  }), [
    selectedVehicle,
    setSelectedVehicle,
    showCheckOutModal,
    setShowCheckOutModal,
    isLoading,
    setIsLoading,
    loadingType,
    setLoadingType,
    showSubscriberWarning,
    setShowSubscriberWarning,
    subscriberWarningPlate,
    setSubscriberWarningPlate,
    handleCheckIn,
    confirmCheckOut,
    handleDeleteVehicle,
  ]);
}
