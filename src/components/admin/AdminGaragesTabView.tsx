import React from 'react';
import { Plus, Search, ChevronLeft, Building2, Loader2, RefreshCw } from 'lucide-react';
import { Garage } from '../../types';
import { safeDate } from '../../utils/dates';
import { FastInput } from '../ui/FastInput';

interface AdminGaragesTabViewProps {
  displayedGarages: Garage[];
  /** Full approved list (not paginated) — the source for the summary figures. */
  statsGarages?: Garage[];
  adminSearch: string;
  setAdminSearch: (s: string) => void;
  /** Phase 3 server search: fail-loud amber strip when the Worker search fails. */
  serverSearchError?: boolean;
  onRetryServerSearch?: () => void;
  onSelectGarage: (garage: Garage) => void;
  onOpenAddGarage: () => void;
  hasMore?: boolean;
  isLoading?: boolean;
  hasError?: boolean;
  onLoadMore?: () => Promise<void>;
  onRefresh?: () => Promise<void>;
}

const DAY_MS = 86_400_000;
/** The signal bar is "days left out of a subscription year" — the number next
 *  to it is always the exact truth; the bar only gives the eye a place to go. */
const BAR_SCALE_DAYS = 365;

export const garageDaysLeft = (g: Garage): number | null => {
  if (g.packageEndsAt == null) return null;
  const end = safeDate(g.packageEndsAt).getTime();
  if (!Number.isFinite(end)) return null;
  return Math.max(0, Math.ceil((end - Date.now()) / DAY_MS));
};

const daysTone = (days: number): 'ok' | 'warn' | 'low' =>
  days <= 7 ? 'low' : days <= 30 ? 'warn' : 'ok';

const TONE_TEXT: Record<'ok' | 'warn' | 'low', string> = {
  ok: 'text-emerald-600 dark:text-emerald-400',
  warn: 'text-amber-600 dark:text-amber-400',
  low: 'text-red-600 dark:text-red-400',
};

const TONE_FILL: Record<'ok' | 'warn' | 'low', string> = {
  ok: 'bg-emerald-500 dark:bg-emerald-400',
  warn: 'bg-amber-500 dark:bg-amber-400',
  low: 'bg-red-500 dark:bg-red-400',
};

export const AdminGaragesTabView: React.FC<AdminGaragesTabViewProps> = ({
  displayedGarages,
  statsGarages,
  adminSearch,
  setAdminSearch,
  serverSearchError,
  onRetryServerSearch,
  onSelectGarage,
  onOpenAddGarage,
  hasMore = false,
  isLoading = false,
  hasError = false,
  onLoadMore,
  onRefresh,
}) => {
  const statSource = statsGarages ?? displayedGarages;
  const dayValues = statSource
    .map(garageDaysLeft)
    .filter((d): d is number => d != null);
  const alertCount = dayValues.filter((d) => d <= 7).length;
  const avgDays = dayValues.length
    ? Math.round(dayValues.reduce((a, d) => a + d, 0) / dayValues.length)
    : null;

  return (
    <div className="grid grid-cols-1 gap-5 arrive-group">
      <div className="flex items-stretch px-1">
        <div className="flex-1 text-center py-1">
          <div className="text-3xl font-black tabular-nums leading-none">{statSource.length}</div>
          <div className="text-[10px] font-bold text-slate-400 dark:text-slate-500 mt-1.5">جراج</div>
        </div>
        <div className="w-px bg-slate-200 dark:bg-slate-800" />
        <div className="flex-1 text-center py-1">
          <div className="text-3xl font-black tabular-nums leading-none">
            {avgDays != null ? avgDays : '—'}
          </div>
          <div className="text-[10px] font-bold text-slate-400 dark:text-slate-500 mt-1.5">متوسط الأيام</div>
        </div>
        <div className="w-px bg-slate-200 dark:bg-slate-800" />
        <div className="flex-1 text-center py-1">
          <div className={`text-3xl font-black tabular-nums leading-none ${alertCount > 0 ? TONE_TEXT.low : ''}`}>
            {alertCount}
          </div>
          <div className="text-[10px] font-bold text-slate-400 dark:text-slate-500 mt-1.5">تنبيه</div>
        </div>
      </div>

      <button
        onClick={onOpenAddGarage}
        className="w-full bg-slate-900 dark:bg-white text-white dark:text-slate-900 py-3.5 rounded-xl font-black text-base flex items-center justify-center gap-3 outline-none"
      >
        <Plus className="w-5 h-5 stroke-[3]" />
        <span>{'إضافة جراج جديد'}</span>
      </button>

      <div className="relative">
        <div className="relative">
          <Search className="absolute right-3.5 top-1/2 -translate-y-1/2 text-slate-400 dark:text-slate-500 w-4 h-4" />
          <FastInput
            type="text"
            placeholder={'بحث بالاسم أو الهاتف...'}
            defaultValue={adminSearch}
            onCommit={setAdminSearch}
            onLiveValue={setAdminSearch}
            className="w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl py-2.5 pr-10 pl-4 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 outline-none focus:ring-1 focus:ring-slate-900 dark:focus:ring-slate-100 font-bold"
            dir="auto"
          />
        </div>
      </div>

      {hasError && (
        <div className="px-4 py-3 flex items-center justify-between gap-3 text-xs font-bold text-red-600 dark:text-red-400 bg-white dark:bg-slate-900 border border-red-200 dark:border-red-900 rounded-xl">
          <span>{'تعذر تحميل قائمة الجراجات.'}</span>
          {onRefresh && <button type="button" onClick={() => void onRefresh()} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-red-200 px-3 dark:border-red-900"><RefreshCw className="w-3.5 h-3.5" /> {'إعادة المحاولة'}</button>}
        </div>
      )}
      {serverSearchError && (
        <div className="px-4 py-3 flex items-center justify-between gap-3 text-xs font-bold text-yellow-700 dark:text-yellow-400 bg-white dark:bg-slate-900 border border-yellow-300 dark:border-yellow-700 rounded-xl">
          <span>{'فشل البحث على الخادم — يتم عرض النتائج المحملة فقط.'}</span>
          {onRetryServerSearch && <button type="button" onClick={onRetryServerSearch} className="inline-flex min-h-11 items-center gap-2 rounded-xl border border-yellow-300 px-3 dark:border-yellow-700"><RefreshCw className="w-3.5 h-3.5" /> {'إعادة المحاولة'}</button>}
        </div>
      )}

      <div className="flex flex-col gap-2 min-h-[120px] arrive-group">
        {displayedGarages.length === 0 ? (
          <div className="py-16 text-center bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800">
            <Building2 className="w-14 h-14 text-slate-300 dark:text-slate-700 mx-auto mb-4" />
            <h3 className="text-base font-black text-slate-900 dark:text-white mb-2">{'لا توجد جراجات'}</h3>
            <p className="text-slate-500 dark:text-slate-400 font-bold text-sm max-w-sm mx-auto">
              {'لم تُضف جراجات بعد — أو لا نتائج مطابقة للبحث.'}
            </p>
          </div>
        ) : (
          displayedGarages.map((g) => {
            const days = garageDaysLeft(g);
            const tone = days != null ? daysTone(days) : null;
            const pct = days != null ? Math.min(100, Math.max(2, Math.round((days / BAR_SCALE_DAYS) * 100))) : 0;
            return (
              <div
                key={g.id}
                onClick={() => {
                  onSelectGarage(g);
                }}
                className={`w-full bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-4 py-3 cursor-pointer group elev-tile`}
              >
                <div className="flex items-center gap-3">
                  <span className="text-mobile-wrap font-bold text-slate-900 dark:text-slate-100 text-sm leading-snug">
                    {g.name}
                  </span>
                  {g.isLocked && (
                    <span className="shrink-0 text-[10px] font-black px-2 py-0.5 rounded-md bg-red-500/10 dark:bg-red-500/25 text-red-500 dark:text-red-400 border border-red-500/20 leading-none">
                      {'مغلق'}
                    </span>
                  )}
                  {days != null && tone && (
                    <span className={`shrink-0 ms-auto text-xl font-black tabular-nums leading-none ${TONE_TEXT[tone]}`}>
                      {days}
                    </span>
                  )}
                  <ChevronLeft className="shrink-0 w-4 h-4 text-slate-300 dark:text-slate-600" />
                </div>
                {days != null && tone && (
                  <div
                    className="mt-2.5 h-1 rounded-full bg-slate-100 dark:bg-slate-800 overflow-hidden"
                    role="progressbar"
                    aria-valuemin={0}
                    aria-valuemax={100}
                    aria-valuenow={pct}
                    aria-label={`أيام متبقية: ${days}`}
                  >
                    <div className={`h-full rounded-full ${TONE_FILL[tone]}`} style={{ width: `${pct}%` }} />
                  </div>
                )}
              </div>
            );
          })
        )}
        {hasMore && onLoadMore && (
          <button type="button" disabled={isLoading} onClick={() => void onLoadMore()} className="w-full min-h-11 mt-1 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-black flex items-center justify-center gap-2 disabled:opacity-50">
            {isLoading ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
            {isLoading ? 'جاري التحميل...' : 'تحميل المزيد'}
          </button>
        )}
      </div>
    </div>
  );
};
