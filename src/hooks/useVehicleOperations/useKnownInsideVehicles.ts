import { useCallback, useMemo, useState } from 'react';
import type { Vehicle } from '../../types';

/**
 * PERF (owner plan 2026-12-01, "instant zero-delay checkout lookup"):
 * an in-memory echo of the vehicles THIS device knows are inside, used to
 * show the red "إصدار فاتورة خروج" button on the keystroke itself — no
 * debounce, no network wait — for every plate the device has seen a
 * Worker-confirmed check-in for.
 *
 * Why an echo and not the old always-on vehicles stream: the stream was
 * retired on 2026-11-23 (PR2) for cost — 1 read per car inside at every
 * login plus a read per change. Re-adding it to power instant lookup would
 * reverse that measured-cost decision. The echo instead reuses data the
 * Worker already returns in the check-in/check-out responses, so it costs
 * ZERO extra Firestore reads.
 *
 * Sources of truth, in order:
 *   1. Worker-confirmed check-in  → markCheckedIn (server vehicle payload,
 *      incl. authoritative entryTime / type / isSubscriber).
 *   2. Worker-confirmed check-out → markLeft (car left, echo cleared).
 *   3. Worker-confirmed delete of an inside car → markLeft.
 *   4. Worker-confirmed entry-type change → markUpdated (type patch,
 *      same zero-extra-reads contract).
 * The debounced server verification in RegistrationCard still runs for
 * every valid typed plate exactly as before — the echo only PRECEDES it
 * (instant UI) and never replaces it, so a stale echo is corrected by the
 * server response and, ultimately, by the Worker's ALREADY_INSIDE /
 * ALREADY_OUTSIDE guards at submit time.
 *
 * The echo is in-memory only: it is rebuilt by actual traffic after a
 * reload, and plates checked in on other devices simply fall back to the
 * existing 250ms server lookup (today's behavior).
 */
export function useKnownInsideVehicles() {
  const [knownInside, setKnownInside] = useState<Vehicle[]>([]);

  const markCheckedIn = useCallback((vehicle: Vehicle) => {
    if (!vehicle?.plateNumberRaw || !vehicle?.garageId) return;
    setKnownInside((prev) => [
      // One entry per plate — a re-check-in replaces any stale echo row.
      ...prev.filter((v) => v.plateNumberRaw !== vehicle.plateNumberRaw),
      vehicle,
    ]);
  }, []);

  const markLeft = useCallback((vehicleId: string) => {
    if (!vehicleId) return;
    setKnownInside((prev) =>
      // Vehicle doc IDs are the normalized plate raw, but filter on both
      // fields so echo rows built from either shape always clear.
      prev.filter((v) => v.id !== vehicleId && v.plateNumberRaw !== vehicleId),
    );
  }, []);

  // Worker-confirmed field patch for an inside car (entry-type change):
  // keeps the echo's tariff in step without any extra reads. The debounced
  // server lookup still corrects it authoritatively on the next type.
  const markUpdated = useCallback((vehicleId: string, patch: Partial<Vehicle>) => {
    if (!vehicleId || !patch || Object.keys(patch).length === 0) return;
    setKnownInside((prev) =>
      prev.map((v) => (v.id === vehicleId || v.plateNumberRaw === vehicleId ? { ...v, ...patch } : v)),
    );
  }, []);

  return useMemo(
    () => ({ knownInside, markCheckedIn, markLeft, markUpdated }),
    [knownInside, markCheckedIn, markLeft, markUpdated],
  );
}
