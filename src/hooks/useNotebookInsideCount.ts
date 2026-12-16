import { useEffect, useState } from 'react';
import { isLocalFirstEnabled } from '../offline/flag';
import { getNotebook } from '../offline/notebookInstance';
import { subscribeNotebookChanged } from '../offline/notebookEvents';

/**
 * useNotebookInsideCount — the dashboard "السيارات بالداخل" counter reads the
 * notebook, the same source the check-in engine enforces.
 *
 * Owner bug report 2026-12-16: the card used to read `garage.carsInside` from
 * the server feed. In the local-first model visits never touch the server, so
 * that field is a frozen relic — it looked right during a session only because
 * the ops hook patched it locally, and every reload brought the stale number
 * back (9 vs 21). The notebook is the visit truth, so it is the only source
 * for this counter while the notebook engine runs.
 *
 * Returns the live count of cars the notebook holds inside, re-read on every
 * notebook change signal (check-in/out/delete). Returns null when the notebook
 * is not running (legacy flag-off escape) or the count is not known yet — the
 * caller falls back to the server field in that case, exactly like every
 * other dual-runtime consumer.
 */
export function useNotebookInsideCount(garageId: string | null | undefined): number | null {
  const [count, setCount] = useState<number | null>(null);
  const notebookEligible = Boolean(garageId) && isLocalFirstEnabled();

  useEffect(() => {
    if (!notebookEligible) {
      setCount(null);
      return;
    }
    let cancelled = false;
    const refresh = async () => {
      try {
        const storage = await getNotebook();
        const inside = await storage.listCarsInside();
        if (!cancelled) setCount(inside.length);
      } catch {
        if (!cancelled) setCount(null);
      }
    };
    void refresh();
    const unsubscribe = subscribeNotebookChanged(() => { void refresh(); });
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [notebookEligible, garageId]);

  return count;
}
