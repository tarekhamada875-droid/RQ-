/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { Spinner } from '../ui/Spinner';

// UX-C soft-loading package. Goal: every wait answers the user's tap with an
// in-place visual — never a dead tap, never a full-screen spinner flash —
// WITHOUT changing any data flow or timing. Three pieces:
//
// 1. DelayedFallback   — shows its children only after `delayMs`. Waits that
//                        resolve faster (warm-cache chunk loads, sub-300ms
//                        session claims) render NOTHING at all, because a
//                        spinner flash on a fast transition makes the app
//                        feel slower, not faster. Route swaps render nothing
//                        at all (owner decision 2026-12-19: skeletons are
//                        retired — a blank beat beats a ghost page).
// 2. ModalSuspenseBackdrop — dimmed layer + small card, rendered while a lazy
//                        modal chunk is downloading, so the first-ever tap on
//                        a modal is never silent.

const DELAY_DEFAULT_MS = 250;

export function DelayedFallback({ delayMs = DELAY_DEFAULT_MS, children }: { delayMs?: number; children: React.ReactNode }) {
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [delayMs]);

  return visible ? <>{children}</> : null;
}

export function ModalSuspenseBackdrop() {
  return (
    <div className="fixed inset-0 z-[60] bg-slate-900/60 dark:bg-slate-950/80 flex items-center justify-center p-4" dir="rtl">
      <div className="bg-white dark:bg-slate-900 rounded-2xl px-8 py-6 flex flex-col items-center gap-3 shadow-lg border border-slate-200 dark:border-slate-800">
        <Spinner className="w-6 h-6 text-amber-500" />
        <span className="text-xs font-bold text-slate-400 dark:text-slate-500">جاري الفتح...</span>
      </div>
    </div>
  );
}
