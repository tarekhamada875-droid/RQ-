import { useCallback, useRef, useMemo } from 'react';
import { Garage, Delegate, View } from '../types';
import type { GarageCreationInput } from '../domain/garage/validation';
import { delegateService, garageService } from '../services';
import { deleteGarageWithRecovery, garageDeletionFailureMessage } from '../services/garageDeletionService';
import type { GarageDeletionProgress } from '../services/garageDeletionService';
import { authService, claimEntitySession, releaseEntitySession, EntityRole } from '../services/authService';
import { safeDate } from '../utils/dates';
import { normalizeDigits, normalizePhone } from '../utils/plates';

import { logDiagnostic } from '../utils/authDiagnosticLogger';
import { classifyAuthFailure } from '../utils/classifyAuthFailure';
import { ensureDeviceSession, getDeviceSessionUser, type DeviceSessionUser } from '../services/deviceSession';

interface UseAdminAndGarageManagementProps {
  allGarages: Garage[];
  delegate: Delegate | null;
  loginPhone: string;
  setLoginPhone: (s: string) => void;
  setUser: (u: DeviceSessionUser | null) => void;
  setGarage: (g: Garage | null) => void;
  setDelegate: (d: Delegate | null) => void;
  setSelectedGarageForDetails: (g: Garage | null) => void;
  setView: (view: View) => void;
  setIsLoading: (b: boolean) => void;
  setShowDeleteConfirm: (b: boolean) => void;
  setGarageDeletionProgress: (p: GarageDeletionProgress | null) => void;
  sessionId: string;
  isOnline: boolean;
  isLoading: boolean;
  closeKeyboard: () => void;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
  refreshAdminLists: () => Promise<void>;
}

interface GarageFormPayload extends GarageCreationInput {
  hasMonthlySubscribers?: boolean;
  createdByDelegateId?: string;
  createdByDelegateName?: string;
  isPending?: boolean;
  [key: string]: unknown;
}

export function useAdminAndGarageManagement({
  allGarages,
  delegate,
  loginPhone,
  setLoginPhone,
  setUser,
  setGarage,
  setDelegate,
  setSelectedGarageForDetails,
  setView,
  setIsLoading,
  setShowDeleteConfirm,
  setGarageDeletionProgress,
  sessionId,
  isOnline,
  isLoading,
  closeKeyboard,
  showToast,
  refreshAdminLists,
}: UseAdminAndGarageManagementProps) {
  // Keep one key for an ambiguous create result so a same-form retry cannot create duplicates.
  const garageCreationAttemptRef = useRef<{ fingerprint: string; idempotencyKey: string } | null>(null);

  // Login via single PIN / Phone credentials
  const handleGarageLogin = useCallback(async (overrideInput?: string, onVerified?: () => void): Promise<'ok' | 'bad'> => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى المحاولة عند عودة النت.', 'error');
      return 'bad';
    }
    const rawInput = (typeof overrideInput === 'string' && overrideInput.trim().length > 0) ? overrideInput : loginPhone;
    const cleanInput = normalizeDigits(rawInput ? rawInput.trim() : '').replace(/\D/g, '');
    if (!cleanInput) {
      showToast('الرقم السري غير صحيح', 'error');
      return 'bad';
    }
    closeKeyboard();
    setIsLoading(true);

    logDiagnostic('LOGIN_ATTEMPT_STARTED', { cleanInputLength: cleanInput.length });

    try {
      let currentUser = getDeviceSessionUser();
      logDiagnostic('LOGIN_CHECK_CURRENT_USER', {
        currentUserPresent: Boolean(currentUser),
        uid: currentUser?.uid || null,
      });

      if (!currentUser) {
        try {
          logDiagnostic('LOGIN_TRIGGERING_DEVICE_SESSION_BOOTSTRAP');
          currentUser = await ensureDeviceSession();
          setUser(currentUser);
          logDiagnostic('LOGIN_DEVICE_SESSION_BOOTSTRAP_SUCCESS', { uid: currentUser.uid });
        } catch (authErr: unknown) {
          logDiagnostic('LOGIN_DEVICE_SESSION_BOOTSTRAP_FAILED', {
            error: (authErr as { message?: string } | null | undefined)?.message || String(authErr),
          });
          console.error("Device session bootstrap failed during login:", authErr);
showToast('تعذر تسجيل الدخول. يرجى المحاولة مرة أخرى', 'error');
          return 'bad';
        }
      }

      logDiagnostic('LOGIN_AUTHENTICATING_CREDENTIALS');
      const authRes = await authService.authenticateUserCredentials({
        input: cleanInput,
        uid: currentUser.uid,
        sessionId
      });

      if (!authRes || !authRes.success || !authRes.role) {
        logDiagnostic('LOGIN_AUTHENTICATE_CREDENTIALS_FAILED', { error: authRes?.error || 'INVALID_PIN' });
        const err = authRes?.error;
        const _authFailure = classifyAuthFailure(err);
        showToast(_authFailure.message, 'error');
        return 'bad';
      }

      const { role, account } = authRes;
      const uid = currentUser.uid;

      const entityId = role === 'admin' ? 'auth_pin'
        : (role === 'delegate' ? account?.id
        : (role === 'garage' ? account?.id : null));

      logDiagnostic('LOGIN_CREDENTIALS_AUTHENTICATED', { role, entityId, uid });

      if (!entityId) {
        showToast('الرقم السري غير صحيح', 'error');
        return 'bad';
      }

      if (authRes.sessionClaimed) {
        logDiagnostic('LOGIN_CLAIM_SESSION_SUCCESS', { role, entityId, serverClaimed: true });
      } else {
        try {
          logDiagnostic('LOGIN_CLAIMING_SESSION', { role, entityId, sessionId, uid });
          await claimEntitySession({
            role: role as EntityRole,
            entityId,
            sessionId,
            uid,
            pin: cleanInput
          });
          logDiagnostic('LOGIN_CLAIM_SESSION_SUCCESS', { role, entityId });
        } catch (claimErr: unknown) {
          logDiagnostic('LOGIN_CLAIM_SESSION_FAILED', {
            error: (claimErr as { message?: string } | null | undefined)?.message || String(claimErr),
            code: (claimErr as { code?: string } | null | undefined)?.code || null,
          });
          console.warn('Login session claim error:', claimErr);
          const errMsg = (claimErr as { message?: string } | null | undefined)?.message || String(claimErr);
          if (errMsg.includes('permission') || errMsg.includes('Permission')) {
            showToast('انتهت الجلسة لعدم النشاط، يرجى تسجيل الدخول مجدداً', 'error');
          } else {
            showToast('تعذر تسجيل الدخول. يرجى المحاولة مرة أخرى', 'error');
          }

          // A failed claim can have committed remotely even when its response was lost.
          // Release only this exact attempted session.
          // REMOVED (2026-11-23): the `isSessionOccupiedError` guard. The Worker
          // never returns SESSION_OCCUPIED / DELEGATE_SESSION_OCCUPIED /
          // ACCESS_DENIED_ACTIVE_SESSION_EXISTS — multi-device login is the
          // actual behavior. The guard was always false and could never fire,
          // so release always runs. See server/auth/sessionMarkers.ts.
          await releaseEntitySession({
            role: role as EntityRole,
            entityId,
            sessionId,
            uid,
          }).catch((releaseError) => {
            console.warn('Failed to release uncertain login claim:', releaseError);
          });
          return 'bad';
        }
      }

      if (role === 'garage' && account) {
        if ((account as Garage | undefined)?.status === 'pending' || (account as Garage | undefined)?.status === 'rejected') {
          showToast('عذراً، هذا الحساب قيد المراجعة والإنشاء من قبل الإدارة', 'error');
          await releaseEntitySession({ role: 'garage', entityId, sessionId, uid }).catch(() => {});
          return 'bad';
        }
      }

      const cleanAccount = account ? { ...account } : null;
      if (cleanAccount && cleanAccount.pin) {
        delete (cleanAccount as { pin?: string }).pin;
      }

      if (onVerified) {
        onVerified();
        await new Promise((resolve) => setTimeout(resolve, 650));
      }

      setLoginPhone('');

      if (role === 'admin') {
        setView('admin_dashboard');
      } else if (role === 'delegate') {
        setDelegate(cleanAccount as Delegate | null);
        setView('delegate_dashboard');
      } else if (role === 'garage') {
        setGarage(cleanAccount as Garage | null);
        setView('garage');
      }

      return 'ok';
    } catch (err: unknown) {
      console.error('Login critical error:', err);
      const errMsg = (err as { message?: string } | null | undefined)?.message || String(err);
      const errCode = (err as { code?: string } | null | undefined)?.code || '';
      if (errCode === 'RATE_LIMIT_EXCEEDED' || errCode === 'RATE_LIMITER_UNAVAILABLE' || errMsg.includes('RATE_LIMIT')) {
        showToast('محاولات كثيرة خاطئة. انتظر دقيقة ثم حاول مرة أخرى', 'error');
      } else if (errMsg.includes('permission') || errMsg.includes('Permission')) {
        showToast('انتهت الجلسة لعدم النشاط، يرجى تسجيل الدخول مجدداً', 'error');
      } else {
        showToast('تعذر تسجيل الدخول. يرجى المحاولة مرة أخرى', 'error');
      }
      return 'bad';
    } finally {
      setIsLoading(false);
    }
  }, [isOnline, loginPhone, closeKeyboard, sessionId, showToast, setView, setGarage, setDelegate, setLoginPhone, setUser, setIsLoading]);

  // Create new garage
  const createNewGarage = useCallback(async (e: React.FormEvent<HTMLFormElement>): Promise<boolean> => {
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى المحاولة عند عودة النت.', 'error');
      return false;
    }
    e.preventDefault();
    setIsLoading(true);
    try {
      const form = e.currentTarget;
      const formData = new FormData(form);
      const data = Object.fromEntries(formData.entries()) as GarageFormPayload;

      // Trial credits are no longer set at creation — the Worker forces
      // isTrial: false and grants a 7-day trial package automatically on admin approval.
      data.hasMonthlySubscribers = false;

      const isDelegateCreation = Boolean(delegate && delegate.id);
      if (isDelegateCreation && delegate) {
        data.createdByDelegateId = delegate.id;
        data.createdByDelegateName = delegate.name;
        data.isPending = true;
      }

      const requestFingerprint = JSON.stringify(data);
      const previousAttempt = garageCreationAttemptRef.current;
      const isRetry = previousAttempt?.fingerprint === requestFingerprint;

      if (isDelegateCreation && delegate && !isRetry) {
        const today = new Date();
        const delegateGaragesCreatedToday = allGarages.filter(g => {
          if (g.createdByDelegateId !== delegate.id) return false;
          if (!g.createdAt) return false;
          const createdDate = safeDate(g.createdAt);
          return createdDate.getDate() === today.getDate() &&
                 createdDate.getMonth() === today.getMonth() &&
                 createdDate.getFullYear() === today.getFullYear();
        });

        if (delegateGaragesCreatedToday.length >= 3) {
          showToast('عذراً، لقد وصلت للحد الأقصى اليومي المسموح به لإنشاء الجراجات وهو 3 جراجات في اليوم.', 'error');
          setIsLoading(false);
          return false;
        }
      }

      // A retry with the exact same payload must reach the Worker first: its
      // idempotency lookup runs before PIN uniqueness checks, which may now see
      // the garage created by the original request.
      //
      // Delegate path (2026-11-15): the delegate must NOT send or set a PIN.
      // The Worker generates one server-side. Skip the client-side PIN
      // uniqueness check (the Worker owns it now) and strip the field from
      // the request body so the delegate path always matches the new contract.
      if (isDelegateCreation) {
        delete data.pin;
      } else if (!isRetry) {
        const pin = ((data.pin as string) || '').trim();
        const pinCheck = await authService.isPinTaken(pin);
        if (pinCheck.taken) {
          showToast(`هذا الرمز السري (PIN) مستخدم بالفعل في حساب آخر: (${pinCheck.name} - ${pinCheck.role})`, 'error');
          setIsLoading(false);
          return false;
        }

        const name = ((data.name as string) || '').trim();
        const phone = normalizePhone((data.phone as string) || '');
        const existing = allGarages.find(g => (phone && g.phone === phone) || g.name === name);
        if (existing) {
          showToast('هذا الجراج (الاسم أو الرقم) مسجل بالفعل', 'error');
          setIsLoading(false);
          return false;
        }
      } else {
        // Admin retry path: keep existing PIN-availability and duplicate-name
        // checks. Delegate retry is impossible — `data.pin` was deleted above
        // and the Worker doesn't expect a PIN for delegates anyway.
        const name = ((data.name as string) || '').trim();
        const phone = normalizePhone((data.phone as string) || '');
        const existing = allGarages.find(g => (phone && g.phone === phone) || g.name === name);
        if (existing) {
          showToast('هذا الجراج (الاسم أو الرقم) مسجل بالفعل', 'error');
          setIsLoading(false);
          return false;
        }
      }

      const idempotencyKey = isRetry && previousAttempt
        ? previousAttempt.idempotencyKey
        : (globalThis.crypto?.randomUUID?.() || `garage-create-${Date.now()}-${Math.random().toString(36).slice(2)}`);
      garageCreationAttemptRef.current = { fingerprint: requestFingerprint, idempotencyKey };
      const result = await garageService.createGarage(data, idempotencyKey, isDelegateCreation ? { skipPinRequirement: true } : undefined);

      if (result.success) {
        if (garageCreationAttemptRef.current?.idempotencyKey === idempotencyKey) garageCreationAttemptRef.current = null;
        showToast(delegate ? 'تم إرسال طلب إنشاء الجراج بنجاح بانتظار موافقة الإدارة' : 'تمت إضافة الجراج بنجاح');
        form.reset();
        closeKeyboard();
        if (!delegate) void refreshAdminLists();
        return true;
      } else {
        showToast(result.error || 'حدث خطأ أثناء إنشاء الجراج', 'error');
        return false;
      }
    } catch (err: unknown) {
      console.error('createNewGarage error:', err);
      showToast((err as { message?: string }).message || 'حدث خطأ أثناء إنشاء الجراج', 'error');
      return false;
    } finally {
      setIsLoading(false);
    }
  }, [isOnline, delegate, allGarages, showToast, closeKeyboard, setIsLoading, refreshAdminLists]);

  // Delete garage
  const deleteGarage = useCallback(async (g: Garage | null) => {
    if (isLoading) return;
    if (!isOnline) {
      showToast('لا يوجد اتصال بالإنترنت. يرجى المحاولة عند عودة النت.', 'error');
      return;
    }
    if (!g) return;
    const garageId = g.id;
    closeKeyboard();
    setIsLoading(true);
    setGarageDeletionProgress({
      phase: 'preparing',
      processed: 0
    });

    try {
      const result = await deleteGarageWithRecovery(garageId, setGarageDeletionProgress);
      if (result.ok === false) {
        showToast(garageDeletionFailureMessage(result), 'error');
        return;
      }
      await refreshAdminLists();
      setShowDeleteConfirm(false);
      setSelectedGarageForDetails(null);
      setView('admin_dashboard');
      showToast('تم حذف الجراج بنجاح');
    } finally {
      setIsLoading(false);
      setGarageDeletionProgress(null);
    }
  }, [isLoading, isOnline, closeKeyboard, showToast, setSelectedGarageForDetails, setView, setIsLoading, setShowDeleteConfirm, setGarageDeletionProgress, refreshAdminLists]);

  const removeDelegate = useCallback(async (id: string) => {
    await delegateService.removeDelegate(id);
    await refreshAdminLists();
  }, [refreshAdminLists]);

  // PR-H2: memoize the return value. Previously exempted in PR-H with
  // incorrect React logic. Now memoized — same fix as useVehicleOperations.
  return useMemo(() => ({
    handleGarageLogin,
    createNewGarage,
    deleteGarage,
    removeDelegate,
  }), [
    handleGarageLogin,
    createNewGarage,
    deleteGarage,
    removeDelegate,
  ]);
}
