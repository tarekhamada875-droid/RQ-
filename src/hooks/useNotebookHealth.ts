/**
 * useNotebookHealth — one hook for the garage dashboard's two health facts:
 *  1. The notebook's copy of the package expiry. The engine enforces the
 *     subscription from THIS copy; the subscription card must display from
 *     the same source or the screen can disagree with the police while
 *     offline (the feed snapshot can be days stale).
 *  2. Storage health: did Chrome refuse persistence (silent-eviction risk)
 *     and was the notebook wiped (flag in localStorage survives an IndexedDB
 *     wipe; both dying together is a consistent fresh start, not a wipe).
 */

import { useEffect, useState } from 'react';
import { isLocalFirstEnabled } from '../offline/flag';
import { getNotebook } from '../offline/notebookInstance';
import { detectNotebookWipe, markNotebookBootstrapped, requestPersistentStorage } from '../offline/storageHealth';

export interface NotebookHealth {
  /** True when the notebook profile exists — display must trust its expiry. */
  hasNotebookProfile: boolean;
  /** The notebook's package expiry; meaningful only when hasNotebookProfile. */
  notebookPackageEndsAt: number | null;
  /** Flag set but profile gone — the notebook was wiped from the phone. */
  wiped: boolean;
  /** null = unsupported/unknown; false = Chrome refused persistence. */
  persistenceGranted: boolean | null;
}

const IDLE: NotebookHealth = {
  hasNotebookProfile: false,
  notebookPackageEndsAt: null,
  wiped: false,
  persistenceGranted: null
};

export function useNotebookHealth(garageId: string | null | undefined): NotebookHealth {
  const [health, setHealth] = useState<NotebookHealth>(IDLE);
  const notebookEligible = Boolean(garageId) && isLocalFirstEnabled();

  useEffect(() => {
    if (!notebookEligible || !garageId) {
      setHealth(IDLE);
      return;
    }
    let cancelled = false;
    void requestPersistentStorage().then((granted) => {
      if (!cancelled && granted !== null) setHealth((prev) => ({ ...prev, persistenceGranted: granted }));
    });
    void (async () => {
      try {
        const storage = await getNotebook();
        const profile = await storage.getGarageProfile();
        if (cancelled) return;
        if (profile?.exists) {
          markNotebookBootstrapped();
          setHealth((prev) => ({
            ...prev,
            hasNotebookProfile: true,
            notebookPackageEndsAt: profile.packageEndsAt,
            wiped: false
          }));
          return;
        }
        const wiped = await detectNotebookWipe();
        if (!cancelled) setHealth((prev) => ({ ...prev, hasNotebookProfile: false, notebookPackageEndsAt: null, wiped }));
      } catch {
        if (!cancelled) setHealth((prev) => ({ ...prev, hasNotebookProfile: false, notebookPackageEndsAt: null, wiped: false }));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [garageId, notebookEligible]);

  return health;
}
