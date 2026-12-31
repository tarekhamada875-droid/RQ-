import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { getCleanPlate, getRawPlate, isPlateValid } from '../../utils/plates';
import { Vehicle } from '../../types';
import { notebookGetVehicleDoc } from '../../offline/localVehicleService';

/** Debounce for the plate lookup — one read fires after the keystrokes
 *  settle, not one read per letter. */
const PLATE_LOOKUP_DEBOUNCE_MS = 250;

interface UsePlateLookupArgs {
  setNewPlateNumber: (plate: string) => void;
  garageId?: string;
  isPlateValid: boolean;
  rawPlate: string;
  knownInsideVehicles?: Vehicle[];
}

/** Owns the inside-vehicle lookup for the typed plate plus the canonical
 *  draft-change path (applyPlateChange) that keeps the draft and the instant
 *  inside-vehicle echo in sync. Pure extraction from RegistrationCard. */
export function usePlateLookup({
  setNewPlateNumber,
  garageId,
  isPlateValid: isPlateValidProp,
  rawPlate,
  knownInsideVehicles,
}: UsePlateLookupArgs) {
  // READS (notebook era): the inside-car check reads the phone's own
  // notebook (notebookGetVehicleDoc), fired 250ms after the keystrokes
  // settle. Zero network — the doc IS the normalized plate.
  //
  // Race safety: a generation counter discards responses that arrive after
  // the plate changed again (backspace → retype), and the debounce timer is
  // cleared on every keystroke so mid-typing states never fire a read.
  const [insideVehicleForPlate, setInsideVehicleForPlate] = useState<Vehicle | null>(null);
  const lookupGenerationRef = useRef(0);

  const knownInsideMap = useMemo(() => {
    const map = new Map<string, Vehicle>();
    for (const v of knownInsideVehicles ?? []) {
      if (v?.plateNumberRaw && v.status === 'inside') map.set(v.plateNumberRaw, v);
    }
    return map;
  }, [knownInsideVehicles]);

  useEffect(() => {
    // Only complete, valid plates are worth a read. Anything else resets
    // the action area. The instant-lookup echo has already answered
    // synchronously in the keystroke handler when it could; this notebook
    // verification remains the authoritative answer for every valid plate.
    if (!garageId || !isPlateValidProp || !rawPlate) {
      lookupGenerationRef.current += 1; // invalidate any in-flight lookup
      setInsideVehicleForPlate(null);
      return;
    }
    const generation = ++lookupGenerationRef.current;
    const timer = setTimeout(async () => {
      try {
        const doc = await notebookGetVehicleDoc(rawPlate);
        if (lookupGenerationRef.current !== generation) return; // a newer lookup superseded this one
        setInsideVehicleForPlate(doc && doc.status === 'inside' ? doc : null);
      } catch {
        // Lookup failure must never block check-in — the buttons stay
        // available and the server-side ALREADY_INSIDE guard is the backstop.
        if (lookupGenerationRef.current === generation) setInsideVehicleForPlate(null);
      }
    }, PLATE_LOOKUP_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [garageId, isPlateValidProp, rawPlate]);

  const applyPlateChange = useCallback((next: string) => {
    // Use getCleanPlate (display-safe, preserves Alef variants like أ)
    // NOT getRawPlate (which normalizes أ → ا for server-side matching).
    const clean = getCleanPlate(next);
    setNewPlateNumber(clean);
    const raw = getRawPlate(clean);
    setInsideVehicleForPlate(
      raw && isPlateValid(clean)
        ? knownInsideMap.get(raw) ?? null
        : null,
    );
  }, [knownInsideMap, setNewPlateNumber]);

  const clearInsideVehicle = useCallback(() => setInsideVehicleForPlate(null), []);

  return { insideVehicleForPlate, applyPlateChange, clearInsideVehicle };
}
