/**
 * useOnlineMoments — wakes the phone's bank errands (local-first Phase 4a).
 *
 * Runs one online moment when the garage dashboard mounts, again every time
 * the device reconnects ('online' event), and when the app comes back to
 * the foreground. Only does anything when the local-first flag is on and
 * the garage has a notebook; otherwise it is a no-op and the app behaves
 * exactly as today.
 */

import { useEffect } from 'react';
import { isLocalFirstEnabled, isPrepaidGarage } from '../offline/flag';
import { runOnlineMoment } from '../offline/onlineMoments';
import type { Garage } from '../types';

/**
 * `garage` gates the wake-up: only CREDIT garages run online moments (they
 * are the ones with a notebook). Subscription garages never bootstrap.
 */
export function useOnlineMoments(garage: Garage | null | undefined): void {
  const garageId = garage?.id;
  const notebookEligible = isLocalFirstEnabled() && isPrepaidGarage(garage);

  useEffect(() => {
    if (!garageId || !notebookEligible) return;

    let running = false;
    const run = () => {
      if (running || document.visibilityState === 'hidden') return;
      running = true;
      void runOnlineMoment(garageId).finally(() => {
        running = false;
      });
    };
    const onVisible = () => {
      if (document.visibilityState === 'visible') run();
    };

    run();
    window.addEventListener('online', run);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('online', run);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [garageId, notebookEligible]);
}
