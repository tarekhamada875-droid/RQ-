import { useEffect, useState } from 'react';
import { getNotebook } from '../offline/notebookInstance';
import { subscribeNotebookChanged } from '../offline/notebookEvents';
import { isLocalFirstEnabled } from '../offline/flag';

/**
 * The chip-box balance bridge — remaining spendable chips in the active box,
 * or null when no box exists (then the server wallet is the balance).
 *
 * Local-first rule: once a box is cut, the server wallet is 0 BY DESIGN (the
 * whole wallet became chips on this phone) — the UI must read the box, or the
 * garage sees "balance empty" while the money sits in the notebook. Chips
 * burned for cars still inside count as spent, exactly like the server door
 * debits at check-in.
 *
 * Reactivity: re-reads on notebook change signals (chip burn, cut, settle),
 * when the connection returns, and when the tab becomes visible. Never
 * throws; on any read failure the caller falls back to the server wallet.
 */
export function useBoxBalance(garageId: string | undefined, enabled: boolean): number | null {
  const [remaining, setRemaining] = useState<number | null>(null);

  useEffect(() => {
    if (!enabled || !isLocalFirstEnabled() || !garageId) {
      setRemaining(null);
      return;
    }

    let cancelled = false;

    const read = () => {
      getNotebook()
        .then(async (storage) => {
          const box = await storage.getBox();
          if (cancelled) return;
          setRemaining(box ? Math.max(0, box.chips - box.burnedSeqs.length) : null);
        })
        .catch(() => {
          if (!cancelled) setRemaining(null);
        });
    };

    read();
    const unsubscribe = subscribeNotebookChanged(read);
    window.addEventListener('online', read);
    window.addEventListener('visibilitychange', read);
    return () => {
      cancelled = true;
      unsubscribe();
      window.removeEventListener('online', read);
      window.removeEventListener('visibilitychange', read);
    };
  }, [garageId, enabled]);

  return remaining;
}
