import React, { useState, useEffect, useRef } from 'react';
import { adminService } from '../../../services';
import type { Subscriber, Garage } from '../../../types';
import { getCleanPlate, getRawPlate } from '../../../utils/plates';
import { getCairoDateKey } from '../../../domain/garage/businessDay';
import { getStorage } from '../../../utils/storage';
import { parseDateKey, formatDateKey } from '../../../utils/dates';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { isLocalFirstEnabled, isPrepaidGarage } from '../../../offline/flag';
import { getNotebook } from '../../../offline/notebookInstance';
import { settleActiveBoxForBankDebit } from '../../../offline/boxService';
import { runOnlineMoment } from '../../../offline/onlineMoments';

// Local-first: a subscriber add/renewal debits 1 credit on the SERVER, but
// with an active chip-box the wallet is 0 by design (the money lives in the
// phone's box). Settle the box first — unused chips refund to the wallet, so
// the debit can go through — and re-cut a fresh box right after (the online
// moment handles it; until then the wallet itself is the balance).
async function prepareWalletForBankDebit(garage: Garage): Promise<void> {
  if (!isLocalFirstEnabled() || !isPrepaidGarage(garage)) return;
  try {
    const storage = await getNotebook();
    await settleActiveBoxForBankDebit(storage);
  } catch {
    // Best-effort: offline settle fails and the debit fails with its normal
    // insufficient-credit error — nothing lost, the next online moment retries.
  }
}

// PR-I: debounce interval for draft persistence. 400ms balances the user's
// typing speed against localStorage write cost. The timer is cleaned up on
// unmount.
const DRAFT_PERSIST_DEBOUNCE_MS = 400;

// Audit F-7 (Phase 3, 2026-11-26): the local parseDateKey/formatDateKey copies
// were deleted. The shared exports from utils/dates.ts are now the single
// definitions. IMPORTANT behavior fix: this local copy previously fell back to
// `new Date(dateKey)` (raw constructor → Invalid Date on bad strings) instead
// of `safeDate(dateKey)` (→ now). That drift meant a bad subscriber expiry
// value could produce a different expiry status on this edit screen vs. the
// list/renew screens. The shared parser unifies the fallback to safeDate, so
// all three screens now agree.

type Duration = '1w' | '2w' | '1m' | 'custom';

type ToastFn = (msg: string, type?: 'success' | 'error' | 'info') => void;

/**
 * Subscriber form state + add/edit/renew/delete handlers.
 *
 * Extracted from SubscribersView so that form keystrokes (plate/name/phone)
 * no longer trigger list re-renders. The list hook owns subscriber[] state;
 * this hook owns the form draft + modal visibility.
 */
export function useSubscriberForm(
  garage: Garage,
  showToast: ToastFn,
  onFormClose: () => void,
) {
  const [showAddModal, setShowAddModal] = useState(false);
  const [editingSubscriber, setEditingSubscriber] = useState<Subscriber | null>(null);
  const [showRenewModal, setShowRenewModal] = useState(false);
  const [activeSubscriberForRenew, setActiveSubscriberForRenew] = useState<Subscriber | null>(null);

  // Form State
  // getStorage = guarded read: returns the default when storage is blocked
  // (Safari private mode / lockdown) instead of throwing during render —
  // the same silent-fallback rule useSystemConfig and useGarageApp follow.
  const [plateNumber, setPlateNumber] = useState(() => getStorage('sub_plate', ''));
  const [ownerName, setOwnerName] = useState(() => getStorage('sub_name', ''));
  const [phone, setPhone] = useState(() => getStorage('sub_phone', ''));
  const [startDate, setStartDate] = useState(getCairoDateKey);
  const [endDate, setEndDate] = useState(() => {
    const nextMonth = parseDateKey(getCairoDateKey());
    nextMonth.setMonth(nextMonth.getMonth() + 1);
    return formatDateKey(nextMonth);
  });
  const [selectedDuration, setSelectedDuration] = useState<Duration>('1m');

  const { isLoading: isSubmitting, run: runSubmitAction } = useAsyncAction();
  const [subscriberToDelete, setSubscriberToDelete] = useState<string | null>(null);
  const [isPlateFocused, setIsPlateFocused] = useState(false);

  const plateContainerRef = useRef<HTMLDivElement>(null);
  const keypadContainerRef = useRef<HTMLDivElement>(null);

  // Duration → endDate auto-sync
  useEffect(() => {
    if (selectedDuration === '1w') {
      const d = parseDateKey(startDate);
      d.setDate(d.getDate() + 7);
      setEndDate(formatDateKey(d));
    } else if (selectedDuration === '2w') {
      const d = parseDateKey(startDate);
      d.setDate(d.getDate() + 14);
      setEndDate(formatDateKey(d));
    } else if (selectedDuration === '1m') {
      const d = parseDateKey(startDate);
      d.setMonth(d.getMonth() + 1);
      setEndDate(formatDateKey(d));
    }
  }, [startDate, selectedDuration]);

  // Close keyboard on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent | TouchEvent) => {
      if (editingSubscriber) return;
      if (
        plateContainerRef.current?.contains(event.target as Node) ||
        keypadContainerRef.current?.contains(event.target as Node)
      ) {
        return;
      }
      setIsPlateFocused(false);
    };

    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('touchstart', handleClickOutside, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('touchstart', handleClickOutside);
    };
  }, [editingSubscriber]);

  // PR-I: draft persistence — debounced 400ms + teardown cleanup.
  // Pre-PR-I: 3 localStorage.setItem calls on every keystroke. Post-PR-I:
  // writes are batched into a single timer that fires 400ms after the
  // last keystroke. The timer is cleared on unmount to prevent writes
  // after the component is gone. clearDraft() + sub_show_modal writer
  // (L114-116) are preserved unchanged.
  useEffect(() => {
    if (!editingSubscriber) {
      const timer = setTimeout(() => {
        try {
          localStorage.setItem('sub_plate', plateNumber);
          localStorage.setItem('sub_name', ownerName);
          localStorage.setItem('sub_phone', phone);
        } catch {
          // Storage blocked (Safari private mode / lockdown) — the draft
          // simply doesn't persist; the form keeps working.
        }
      }, DRAFT_PERSIST_DEBOUNCE_MS);
      // PR-I: teardown — clear the timer on unmount or when deps change.
      // Without this, the timer could fire after unmount and write stale
      // values to localStorage (e.g. if the user navigated away mid-typing).
      return () => clearTimeout(timer);
    }
  }, [plateNumber, ownerName, phone, editingSubscriber]);

  useEffect(() => {
    try {
      localStorage.setItem('sub_show_modal', String(showAddModal));
    } catch {
      // Storage blocked — the modal-open flag simply doesn't persist.
    }
  }, [showAddModal]);

  const clearDraft = () => {
    try {
      localStorage.removeItem('sub_plate');
      localStorage.removeItem('sub_name');
      localStorage.removeItem('sub_phone');
      localStorage.removeItem('sub_show_modal');
    } catch {
      // Storage blocked — nothing to clear.
    }
  };

  const handleVirtualKeyPress = (key: string) => {
    // Use getCleanPlate (display-safe, preserves Alef variants like أ)
    // NOT getRawPlate (which normalizes أ → ا for server-side matching).
    const clean = getCleanPlate(plateNumber + key);
    setPlateNumber(clean);
  };

  const formatDisplayDate = (dateStr: string) => {
    if (!dateStr) return '';
    const parts = dateStr.split('-');
    if (parts.length === 3) {
      return `${parts[2]}/${parts[1]}/${parts[0]}`;
    }
    return dateStr;
  };

  const handleOpenAdd = () => {
    setEditingSubscriber(null);
    setPlateNumber('');
    setOwnerName('');
    setPhone('');
    clearDraft();
    const today = getCairoDateKey();
    const nextMonth = parseDateKey(today);
    nextMonth.setMonth(nextMonth.getMonth() + 1);
    setStartDate(today);
    setEndDate(formatDateKey(nextMonth));
    setSelectedDuration('1m');
    setIsPlateFocused(true);
    setShowAddModal(true);
  };

  const handleOpenEdit = (s: Subscriber) => {
    setEditingSubscriber(s);
    setPlateNumber(s.plateNumber);
    setOwnerName(s.ownerName);
    setPhone(s.phone);
    setStartDate(s.startDate);
    setEndDate(s.endDate);
    setIsPlateFocused(false);

    try {
      const start = parseDateKey(s.startDate);
      const end = parseDateKey(s.endDate);
      const diffTime = end.getTime() - start.getTime();
      const diffDays = Math.round(diffTime / (1000 * 60 * 60 * 24));
      if (diffDays === 7) {
        setSelectedDuration('1w');
      } else if (diffDays === 14) {
        setSelectedDuration('2w');
      } else if (diffDays >= 28 && diffDays <= 32) {
        setSelectedDuration('1m');
      } else {
        setSelectedDuration('custom');
      }
    } catch {
      setSelectedDuration('custom');
    }

    setShowAddModal(true);
  };

  const handleOpenRenew = (s: Subscriber) => {
    setActiveSubscriberForRenew(s);
    setShowRenewModal(true);
  };

  const handleConfirmRenew = async (type: 'week' | 'two_weeks' | 'month') => {
    if (!activeSubscriberForRenew) return;

    await runSubmitAction(async () => {
      const todayKey = getCairoDateKey();
      const today = parseDateKey(todayKey);
      const currentEndDate = parseDateKey(activeSubscriberForRenew.endDate);
      const baseDate = currentEndDate >= today ? currentEndDate : today;

      const newEndDate = new Date(baseDate);
      if (type === 'week') {
        newEndDate.setDate(newEndDate.getDate() + 7);
      } else if (type === 'two_weeks') {
        newEndDate.setDate(newEndDate.getDate() + 14);
      } else {
        newEndDate.setMonth(newEndDate.getMonth() + 1);
      }

      const newDates = {
        startDate: currentEndDate >= today ? activeSubscriberForRenew.startDate : todayKey,
        endDate: formatDateKey(newEndDate),
      };

      await prepareWalletForBankDebit(garage);
      await adminService.renewSubscriber(garage.id, activeSubscriberForRenew.id, newDates);
      runOnlineMoment(garage.id);

      const label = type === 'week' ? 'أسبوع' : type === 'two_weeks' ? 'أسبوعين' : 'شهر واحد';
      showToast(`تم تجديد الاشتراك بنجاح لمدة ${label}`, 'success');
      setShowRenewModal(false);
      setActiveSubscriberForRenew(null);
    }, (err: unknown) => {
      const errMsg = (err as { message?: string })?.message || String(err);
      if (errMsg.includes('INSUFFICIENT_PAID_CREDITS') || errMsg.includes('INSUFFICIENT_ELIGIBLE_CREDITS')) {
        showToast('رصيدك خلص — تجديد الاشتراك محتاج 1 رصيد مدفوع. اشحن الأول', 'error');
      } else {
        showToast('حصل خطأ في تجديد الاشتراك', 'error');
      }
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!plateNumber || !ownerName || !phone || !startDate || !endDate) {
      showToast('كمّل البيانات كلها الأول', 'error');
      return;
    }

    await runSubmitAction(async () => {
      const cleanPlate = getCleanPlate(plateNumber);
      const rawPlate = getRawPlate(plateNumber);

      const subscriberData = editingSubscriber
        ? {
            // Edit mode: dates are immutable (use the renew button to extend).
            // Only send the editable fields. The Worker rejects date changes.
            plateNumber: cleanPlate,
            plateNumberRaw: rawPlate,
            ownerName,
            phone,
            garageId: garage.id,
          }
        : {
            plateNumber: cleanPlate,
            plateNumberRaw: rawPlate,
            ownerName,
            phone,
            startDate,
            endDate,
            garageId: garage.id,
          };

      if (editingSubscriber) {
        await adminService.updateSubscriber(garage.id, editingSubscriber.id, subscriberData);
        showToast('تم تحديث بيانات المشترك بنجاح', 'success');
      } else {
        try {
          await prepareWalletForBankDebit(garage);
          await adminService.addSubscriber(garage.id, subscriberData);
          runOnlineMoment(garage.id);
          showToast('تمت إضافة المشترك بنجاح', 'success');
          clearDraft();
        } catch (error: any) {
          if (
            error?.message?.includes('INSUFFICIENT_PAID_CREDITS') ||
            error?.message?.includes('INSUFFICIENT_ELIGIBLE_CREDITS') ||
            error?.message?.includes('INSUFFICIENT_BALANCE')
          ) {
            showToast('عفواً، رصيد الجراج لا يكفي لإتمام العملية.', 'error');
            return;
          }
          throw error;
        }
      }
      setPlateNumber('');
      setOwnerName('');
      setPhone('');
      setShowAddModal(false);
      onFormClose();
    }, (error: unknown) => {
      let errorMsg = 'حدث خطأ أثناء الحفظ';

      try {
        const msg = typeof error === 'string' ? error : (error as { message?: string })?.message;
        if (msg && msg.startsWith('{') && msg.endsWith('}')) {
          const detailed = JSON.parse(msg);
          errorMsg = `خطأ: ${detailed.error || 'غير معروف'}`;
        }
      } catch {
        // ignore parsing error
      }

      showToast(errorMsg, 'error');
    });
  };

  const handleDelete = (id: string) => {
    setSubscriberToDelete(id);
  };

  const confirmDelete = async () => {
    if (!subscriberToDelete) return;
    try {
      await adminService.deleteSubscriber(garage.id, subscriberToDelete);
      showToast('تم حذف المشترك بنجاح', 'success');
    } catch {
      showToast('حدث خطأ أثناء الحذف', 'error');
    } finally {
      setSubscriberToDelete(null);
    }
  };

  return {
    // Modal visibility
    showAddModal,
    setShowAddModal,
    showRenewModal,
    setShowRenewModal,
    editingSubscriber,
    activeSubscriberForRenew,
    setActiveSubscriberForRenew,
    // Form fields
    plateNumber,
    setPlateNumber,
    ownerName,
    setOwnerName,
    phone,
    setPhone,
    startDate,
    setStartDate,
    endDate,
    setEndDate,
    selectedDuration,
    setSelectedDuration,
    isPlateFocused,
    setIsPlateFocused,
    // Refs
    plateContainerRef,
    keypadContainerRef,
    // Submit state
    isSubmitting,
    subscriberToDelete,
    setSubscriberToDelete,
    // Handlers
    handleVirtualKeyPress,
    handleOpenAdd,
    handleOpenEdit,
    handleOpenRenew,
    handleConfirmRenew,
    handleSubmit,
    handleDelete,
    confirmDelete,
    formatDisplayDate,
  };
}
