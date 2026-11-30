/**
 * Vehicle-operation overlay & loading state — selected vehicle, checkout
 * modal, subscriber warning, and the loading flags, with the D6 rule that
 * only one overlay can be open at a time. The overlay setters are INTENTIONALLY
 * plain functions (recreated every render), exactly as in the original
 * single-file hook — the returned object's memo in the coordinator depends on
 * them, so its reference stability must not change. Split from
 * useVehicleOperations.ts (F1, pure move).
 */
import { useState } from 'react';
import { Vehicle } from '../../types';

export function useVehicleOverlayState() {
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

  return {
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
  };
}
