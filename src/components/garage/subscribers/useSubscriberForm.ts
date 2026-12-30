import React, { useState, useEffect, useRef } from 'react';
import type { Subscriber, Garage } from '../../../types';
import { getCleanPlate, getRawPlate } from '../../../utils/plates';
import {
  diffCairoDateKeys,
  getCairoDateKey,
  shiftCairoDateKey,
  shiftCairoDateKeyMonths,
} from '../../../../shared/domain/cairoDate';
import { calculateSubscriberRenewalDates } from '../../../../shared/domain/subscriberLifecycle';
import { getStorage } from '../../../utils/storage';
import {
  SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY,
  SUBSCRIBER_DRAFT_NAME_STORAGE_KEY,
  SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY,
  SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY,
} from '../../../utils/storageKeys';
import { useAsyncAction } from '../../../hooks/useAsyncAction';
import { localSubscriberErrorMessage, localSubscriberService } from '../../../offline/subscriberService';

// PR-I: debounce interval for draft persistence. 400ms balances the user's
// typing speed against localStorage write cost. The timer is cleaned up on
// unmount.
const DRAFT_PERSIST_DEBOUNCE_MS = 400;


type Duration = '1w' | '2w' | '1m' | 'custom';

const endDateForDuration = (startDate: string, duration: Duration): string => {
  if (duration === '1w') return shiftCairoDateKey(startDate, 7);
  if (duration === '2w') return shiftCairoDateKey(startDate, 14);
  if (duration === '1m') return shiftCairoDateKeyMonths(startDate, 1);
  return '';
};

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
) {
  const [showAddModal, setShowAddModal] = useState(() => getStorage(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY, false));
  const [editingSubscriber, setEditingSubscriber] = useState<Subscriber | null>(null);
  const [showRenewModal, setShowRenewModal] = useState(false);
  const [activeSubscriberForRenew, setActiveSubscriberForRenew] = useState<Subscriber | null>(null);

  // Form State
  // getStorage = guarded read: returns the default when storage is blocked
  // (Safari private mode / lockdown) instead of throwing during render —
  // the same silent-fallback rule useSystemConfig and useGarageApp follow.
  const [plateNumber, setPlateNumber] = useState(() => getStorage(SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY, ''));
  const [ownerName, setOwnerName] = useState(() => getStorage(SUBSCRIBER_DRAFT_NAME_STORAGE_KEY, ''));
  const [phone, setPhone] = useState(() => getStorage(SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY, ''));
  const [startDate, setStartDate] = useState(getCairoDateKey);
  const [endDate, setEndDate] = useState(() => endDateForDuration(getCairoDateKey(), '1m'));
  const [selectedDuration, setSelectedDuration] = useState<Duration>('1m');

  const { isLoading: isSubmitting, run: runSubmitAction } = useAsyncAction();
  const [subscriberToDelete, setSubscriberToDelete] = useState<string | null>(null);
  const [isPlateFocused, setIsPlateFocused] = useState(false);

  const plateContainerRef = useRef<HTMLDivElement>(null);
  const keypadContainerRef = useRef<HTMLDivElement>(null);

  // Duration → endDate auto-sync
  useEffect(() => {
    if (selectedDuration === 'custom') return;
    const nextEndDate = endDateForDuration(startDate, selectedDuration);
    if (nextEndDate) setEndDate(nextEndDate);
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
  // after the component is gone. Draft fields and the add-modal flag use
  // the canonical storage keys.
  useEffect(() => {
    if (!editingSubscriber) {
      const timer = setTimeout(() => {
        try {
          localStorage.setItem(SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY, plateNumber);
          localStorage.setItem(SUBSCRIBER_DRAFT_NAME_STORAGE_KEY, ownerName);
          localStorage.setItem(SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY, phone);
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
      localStorage.setItem(
        SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY,
        String(showAddModal && !editingSubscriber),
      );
    } catch {
      // Storage blocked — the modal-open flag simply doesn't persist.
    }
  }, [showAddModal, editingSubscriber]);

  const clearDraft = () => {
    try {
      localStorage.removeItem(SUBSCRIBER_DRAFT_PLATE_STORAGE_KEY);
      localStorage.removeItem(SUBSCRIBER_DRAFT_NAME_STORAGE_KEY);
      localStorage.removeItem(SUBSCRIBER_DRAFT_PHONE_STORAGE_KEY);
      localStorage.removeItem(SUBSCRIBER_DRAFT_SHOW_MODAL_STORAGE_KEY);
    } catch {
      // Storage blocked — nothing to clear.
    }
  };

  const handleVirtualKeyPress = (key: string) => {
    // Use getCleanPlate (display-safe, preserves Alef variants like أ)
    // NOT getRawPlate (which normalizes أ → ا for canonical plate matching).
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
    setStartDate(today);
    setEndDate(endDateForDuration(today, '1m'));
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

    const diffDays = diffCairoDateKeys(s.startDate, s.endDate);
    if (diffDays === 7) {
      setSelectedDuration('1w');
    } else if (diffDays === 14) {
      setSelectedDuration('2w');
    } else if (diffDays !== null && diffDays >= 28 && diffDays <= 32) {
      setSelectedDuration('1m');
    } else {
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
      const newDates = calculateSubscriberRenewalDates(
        activeSubscriberForRenew,
        getCairoDateKey(),
        type,
      );
      if (!newDates) throw new Error('INVALID_SUBSCRIBER_DATE_RANGE');

      await localSubscriberService.renew(garage.id, activeSubscriberForRenew.id, newDates);

      const label = type === 'week' ? 'أسبوع' : type === 'two_weeks' ? 'أسبوعين' : 'شهر واحد';
      showToast(`تم تجديد الاشتراك بنجاح لمدة ${label}`, 'success');
      setShowRenewModal(false);
      setActiveSubscriberForRenew(null);
    }, (error: unknown) => {
      showToast(localSubscriberErrorMessage(error), 'error');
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
        await localSubscriberService.update(garage.id, editingSubscriber.id, subscriberData);
        showToast('تم تحديث بيانات المشترك بنجاح', 'success');
      } else {
        await localSubscriberService.add(garage.id, subscriberData);
        showToast('تمت إضافة المشترك بنجاح', 'success');
        clearDraft();
      }
      setPlateNumber('');
      setOwnerName('');
      setPhone('');
      setShowAddModal(false);
    }, (error: unknown) => {
      showToast(localSubscriberErrorMessage(error), 'error');
    });
  };

  const handleDelete = (id: string) => {
    setSubscriberToDelete(id);
  };

  const confirmDelete = async () => {
    if (!subscriberToDelete) return;
    try {
      await localSubscriberService.delete(garage.id, subscriberToDelete);
      showToast('تم حذف المشترك بنجاح', 'success');
    } catch (error) {
      showToast(localSubscriberErrorMessage(error), 'error');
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
