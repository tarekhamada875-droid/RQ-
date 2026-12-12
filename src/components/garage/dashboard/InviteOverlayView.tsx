/**
 * PR L — invite overlay screen (garage dashboard side menu).
 *
 * Replaces the inline invite button that floated at the bottom of the garage
 * dashboard main view (PR K). Now it's a proper overlay screen opened from
 * the drawer, following the same pattern as CreditGrantHistoryView.
 *
 * Completes PR K Part C.4: sender-visibility counts (invitedCount + waitingFirstPurchase)
 * fetched from GET /api/invite/referrals.
 */
import { useEffect, useState, memo } from 'react';
import { ChevronRight } from 'lucide-react';
import { Garage } from '../../../types';
import { InviteShareButton } from '../../public/InviteShareButton';
import { inviteService } from '../../../services/inviteService';
import { useBodyScrollLock } from '../../../hooks/useBodyScrollLock';

interface InviteOverlayViewProps {
  garage: Garage;
  onClose: () => void;
}

export const InviteOverlayView = memo(({ garage, onClose }: InviteOverlayViewProps) => {
  const [invitedCount, setInvitedCount] = useState<number | null>(null);
  const [waitingFirstPurchase, setWaitingFirstPurchase] = useState<number | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);

  useBodyScrollLock();

  useEffect(() => {
    let isMounted = true;
    setIsLoading(true);
    setHasError(false);

    inviteService.getReferrals()
      .then((res) => {
        if (!isMounted) return;
        if (res.success) {
          setInvitedCount(res.invitedCount ?? 0);
          setWaitingFirstPurchase(res.waitingFirstPurchase ?? 0);
        } else {
          setHasError(true);
        }
      })
      .catch(() => {
        if (!isMounted) return;
        setHasError(true);
      })
      .finally(() => {
        if (isMounted) setIsLoading(false);
      });

    return () => {
      isMounted = false;
    };
  }, []);

  return (
    <div className="fixed inset-0 bg-[#faf9f6] dark:bg-slate-950 z-[100] flex flex-col pt-safe px-safe overflow-hidden screen-slide" dir="rtl">
      <header className="relative bg-[#faf9f6] dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3.5 z-40 w-full shrink-0">
        <div className="max-w-2xl mx-auto flex items-center gap-3 w-full">
          <button
            type="button"
            onClick={onClose}
            className="w-10 h-10 bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 rounded-xl flex items-center justify-center outline-none shrink-0"
            aria-label="الرجوع"
            title="رجوع"
          >
            <ChevronRight className="w-5.5 h-5.5 text-amber-400 dark:text-slate-950 stroke-[3.5]" />
          </button>
          <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 tracking-tight leading-none">دعوة صاحب جراج</h1>
        </div>
      </header>

      <main className="flex-1 w-full max-w-2xl mx-auto p-4 sm:p-6 pb-10 overflow-y-auto custom-scrollbar stable-scrollbar">
        {/* Explanation */}
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-5 mb-4">
          <p className="text-sm font-bold text-slate-700 dark:text-slate-300 leading-relaxed">
            شارك رابط التطبيق مع أصحاب الجراجات — عند أول شحن حقيقي من جراج دعوته تحصل على 10 كريدت تلقائيًا
          </p>
        </div>

        {/* Share button */}
        <div className="flex justify-center mb-6">
          <InviteShareButton garageId={garage.id} variant="solid" />
        </div>

        {/* Sender visibility counts (PR K Part C.4) */}
        <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 px-5 py-5">
          {isLoading ? (
            <div className="h-6 rounded-lg bg-slate-200 dark:bg-slate-800 animate-pulse" />
          ) : hasError ? (
            <p className="text-sm font-bold text-rose-600 dark:text-rose-400 text-center">
              تعذر تحميل إحصائيات الدعوات. حاول مرة أخرى.
            </p>
          ) : (
            <p className="text-sm font-bold text-slate-700 dark:text-slate-300 text-center">
              دعواتك: <span className="font-mono text-amber-600 dark:text-amber-400">{invitedCount}</span>
              {' — '}
              في انتظار أول شحن: <span className="font-mono text-amber-600 dark:text-amber-400">{waitingFirstPurchase}</span>
            </p>
          )}
        </div>
      </main>
    </div>
  );
});
