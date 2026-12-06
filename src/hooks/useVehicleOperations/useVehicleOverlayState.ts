/**
 * Vehicle-operation overlay & loading state — selected vehicle, subscriber
 * warning, and the loading flags, with the D6 rule that only one overlay can
 * be open at a time. The overlay setters are INTENTIONALLY plain functions
 * (recreated every render), exactly as in the original single-file hook — the
 * returned object's memo in the coordinator depends on them, so its reference
 * stability must not change. Split from useVehicleOperations.ts (F1, pure
 * move). The old showCheckOutModal state was removed with the dead
 * CheckOutModal (2026-12-05) — checkout now happens in-place on the receipt.
 */
import { useState } from 'react';
import { Vehicle } from '../../types';

export function useVehicleOverlayState() {
  const [selectedVehicle, setSelectedVehicle] = useState<Vehicle | null>(null);

  // Audit D6 (Phase 7, 2026-11-06): close all overlays before opening a
  // new one — "two modals open" becomes impossible.
  const closeAllOverlays = () => {
    setShowSubscriberWarning(false);
  };
  const setShowSubscriberWarning = (val: boolean) => {
    if (val) closeAllOverlays();
    _setShowSubscriberWarning(val);
  };
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [loadingType, setLoadingType] = useState<'hourly' | 'overnight' | 'checkout' | 'delete' | 'changeType' | 'general' | null>(null);

  const [showSubscriberWarning, _setShowSubscriberWarning] = useState<boolean>(false);
  const [subscriberWarningPlate, setSubscriberWarningPlate] = useState<string>('');

  return {
    selectedVehicle,
    setSelectedVehicle,
    isLoading,
    setIsLoading,
    loadingType,
    setLoadingType,
    showSubscriberWarning,
    setShowSubscriberWarning,
    subscriberWarningPlate,
    setSubscriberWarningPlate,
  };
}
