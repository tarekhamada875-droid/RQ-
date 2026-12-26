/**
 * useOnlineMoments — wakes the phone's online moments (sync errands).
 *
 * Runs one online moment when the garage dashboard mounts, again every time
 * the device reconnects ('online' event), and when the app comes back to
 * the foreground. Only does anything when a garage is loaded and
 * the garage has a notebook; otherwise it is a no-op and the app behaves
 * exactly as today.
 */

import { useEffect } from 'react';
import { runOnlineMoment } from '../offline/onlineMoments';
import type { Garage } from '../types';

/**
 * `garage` gates the wake-up: online moments run for every garage with a
 * notebook — the bootstrap seeds the profile, later moments sync flags,
 * rates, expiry, and the subscriber delta.
 */
export function useOnlineMoments(garage: Garage | null | undefined): void {
  const garageId = garage?.id;
  useEffect(() => {
    if (!garageId) return;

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
  }, [garageId]);
}
