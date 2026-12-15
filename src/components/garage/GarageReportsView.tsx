import { useState, useMemo, memo, useEffect, useCallback } from 'react';
import {
  ChevronRight,
  AlertTriangle,
  Calendar,
  CalendarDays,
  TrendingUp,
} from 'lucide-react';
import { FullScreenSheet } from '../ui/FullScreenSheet';
import { Garage } from '../../types';
import { garageService, vehicleService, GarageDashboardSummary, isFreshGarageDashboardSummary } from '../../services';
import { formatArabicDigits } from '../../utils/plates';
import { GarageReportStatCard } from './reports/GarageReportStatCard';
import {
  type GarageReportFallbackStats,
  buildGarageReportStatsFromDailyStats,
  pickReportsNoticeState,
} from './reports/garageReportStats';
import { isLocalFirstEnabled, isPrepaidGarage } from '../../offline/flag';
import { getNotebook } from '../../offline/notebookInstance';
import { notebookDailyReport, notebookMonthlyReport } from '../../offline/notebookReports';

type ReportViewMode = 'initial' | 'daily' | 'monthly';

interface GarageReportsViewProps {
  garage: Garage;
  onClose: () => void;
  showToast?: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

export const GarageReportsView = memo(({
  garage,
  onClose,
  showToast,
}: GarageReportsViewProps) => {
  // ── View mode: 'initial' shows buttons, 'daily' shows today's report,
  //    'monthly' shows 30-day total revenue. ──────────────────────────
  const [viewMode, setViewMode] = useState<ReportViewMode>('initial');

  // ── Daily report state (existing) ──────────────────────────────────
  // PR E (wiring audit): the fallback stats come from ONE daily_stats doc
  // read (the same doc the Worker summary serves), not from an activity-log
  // listener — the check-out route no longer writes check_out activity logs.
  // The old localGarage mirror state (written, never read) is retired too.
  const [fallbackStats, setFallbackStats] = useState<GarageReportFallbackStats | null>(null);
  const [isInitialLoad, setIsInitialLoad] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [dashboardSummary, setDashboardSummary] = useState<GarageDashboardSummary | null>(null);

  // ── Monthly report state (new) ─────────────────────────────────────
  const [monthlyRevenue, setMonthlyRevenue] = useState<number | null>(null);
  const [monthlyLoading, setMonthlyLoading] = useState(false);
  const [monthlyError, setMonthlyError] = useState(false);
  const [monthlyDaysWithData, setMonthlyDaysWithData] = useState(0);

  // Local-first garages (credit garages, Phase 4b) report from the phone's
  // notebook — the garage-private history IS the truth, and it works with
  // zero network. Everyone else keeps the server fetches.
  const useNotebookReports = isLocalFirstEnabled() && isPrepaidGarage(garage);

  // ── Daily report: fetch server summary + one-doc fallback ──────
  // Only runs when viewMode === 'daily'. This replaces the old on-demand
  // activity-log listener (which cost ~50 reads per reports visit and could
  // truncate at its 50-row cap) with ONE extra doc read on the same parallel
  // batch. The fallback read never blocks the view: it resolves to null on
  // failure and the view falls back to zeros honestly.
  const refreshFromFirestore = useCallback(async () => {
    if (!garage?.id) return;
    setHasError(false);
    try {
      // The garage read intentionally has no catch: a failure here (network,
      // revoked session) must surface as the view's error state, as before.
      // The summary and fallback reads degrade to null and render honestly.
      const [freshGarage, freshSummary, fallbackDoc] = await Promise.all([
        garageService.getGarageById(garage.id),
        garageService.getDashboardSummary(garage.id).catch(() => null),
        vehicleService.getTodayStatsFallback(garage.id).catch(() => null)
      ]);
      void freshGarage; // fetched for its error signal; the view reads `garage` from props
      setDashboardSummary(freshSummary);
      setFallbackStats(fallbackDoc ? buildGarageReportStatsFromDailyStats(fallbackDoc) : null);
    } catch {
      setHasError(true);
      showToast?.('تعذر تحديث بيانات التقارير. حاول مرة أخرى.', 'error');
    } finally {
      setIsInitialLoad(false);
    }
  }, [garage?.id, showToast]);

  useEffect(() => {
    if (viewMode !== 'daily' || !garage?.id) return;
    if (useNotebookReports) {
      let active = true;
      setIsInitialLoad(true);
      void getNotebook().then((storage) => notebookDailyReport(storage)).then((report) => {
        if (!active) return;
        setDashboardSummary(null);
        setFallbackStats({
          totalExited: report.totalExited,
          hourlyExited: report.hourlyExited,
          overnightExited: report.overnightExited,
          todayRevenue: report.todayRevenue
        });
        setIsInitialLoad(false);
      });
      return () => { active = false; };
    }
    setIsInitialLoad(true);
    // PR E: no listener anymore — refreshFromFirestore fetches the summary
    // AND the one-doc fallback in one parallel batch.
    refreshFromFirestore();
  }, [viewMode, garage?.id, refreshFromFirestore, useNotebookReports]);

  // ── Monthly report: fetch 30-day revenue from daily_stats ──────────
  useEffect(() => {
    if (viewMode !== 'monthly' || !garage?.id) return;
    if (useNotebookReports) {
      let active = true;
      setMonthlyLoading(true);
      setMonthlyError(false);
      void getNotebook().then((storage) => notebookMonthlyReport(storage)).then((report) => {
        if (!active) return;
        setMonthlyRevenue(report.totalRevenue);
        setMonthlyDaysWithData(report.daysWithData);
      })
        .catch(() => {
          if (!active) return;
          setMonthlyError(true);
        })
        .finally(() => {
          if (active) setMonthlyLoading(false);
        });
      return () => { active = false; };
    }
    let active = true;
    setMonthlyLoading(true);
    setMonthlyError(false);
    vehicleService.getMonthlyRevenue(garage.id)
      .then((result) => {
        if (!active) return;
        setMonthlyRevenue(result.totalRevenue);
        setMonthlyDaysWithData(result.daysWithData);
      })
      .catch(() => {
        if (!active) return;
        setMonthlyError(true);
      })
      .finally(() => {
        if (active) setMonthlyLoading(false);
      });
    return () => { active = false; };
  }, [viewMode, garage?.id, useNotebookReports]);

  // ── Back button: daily/monthly → initial, initial → close ─────────
  const handleBack = () => {
    if (viewMode !== 'initial') {
      setViewMode('initial');
    } else {
      onClose();
    }
  };

  // ── Daily stats computation ──────────────────────────────────
  const stats = useMemo(() => {
    const freshSummaryIsUsable = isFreshGarageDashboardSummary(dashboardSummary);
    const reportAggregate = freshSummaryIsUsable ? dashboardSummary.report : undefined;
    const fallback = fallbackStats ?? { totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 };

    return {
      totalExited: freshSummaryIsUsable ? dashboardSummary.exitsToday : fallback.totalExited,
      hourlyExited: reportAggregate?.hourlyExited ?? fallback.hourlyExited,
      overnightExited: reportAggregate?.overnightExited ?? fallback.overnightExited,
      todayRevenue: freshSummaryIsUsable
        ? dashboardSummary.netRevenue
        : fallback.todayRevenue
    };
  }, [dashboardSummary, fallbackStats]);

  // ────────────────────────────────────────────────────────────────────
  //  RENDER
  // ────────────────────────────────────────────────────────────────────

  return (
    <FullScreenSheet className="select-none">
      {/* Header */}
      <header className="relative bg-[#faf9f6] dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3.5 z-40 w-full shrink-0">
        <div className="max-w-2xl mx-auto flex items-center gap-3 w-full">
          <button
            onClick={handleBack}
            className="w-10 h-10 bg-slate-900 dark:bg-amber-400 text-amber-400 dark:text-slate-950 rounded-xl flex items-center justify-center outline-none shrink-0"
            aria-label="الرجوع"
            title="رجوع"
          >
            <ChevronRight className="w-5.5 h-5.5 text-amber-400 dark:text-slate-950 stroke-[3.5]" />
          </button>
          <div>
            <h1 className="text-xl font-black text-slate-900 dark:text-slate-100 tracking-tight leading-none">تقارير وإحصائيات الجراج</h1>
          </div>
        </div>
      </header>

      {/* ── INITIAL: two buttons in the middle ──────────────────────── */}
      {viewMode === 'initial' && (
        <div className="flex-1 flex flex-col items-center justify-center p-6 gap-4">
          <button
            onClick={() => setViewMode('daily')}
            className="w-full max-w-sm flex items-center gap-4 p-5 bg-white dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-800 rounded-2xl hover:border-amber-500 dark:hover:border-amber-500 tactile-press outline-none cursor-pointer elev-tile"
          >
            <div className="w-12 h-12 bg-amber-500/10 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 rounded-xl flex items-center justify-center shrink-0">
              <Calendar className="w-6 h-6" />
            </div>
            <div className="text-right flex-1">
              <p className="font-black text-slate-900 dark:text-white text-base">تقرير اليوم</p>
              <p className="text-xs font-bold text-slate-400 dark:text-slate-500">إيرادات وحركات النهارده</p>
            </div>
          </button>

          <button
            onClick={() => setViewMode('monthly')}
            className="w-full max-w-sm flex items-center gap-4 p-5 bg-white dark:bg-slate-900 border-2 border-slate-200 dark:border-slate-800 rounded-2xl hover:border-amber-500 dark:hover:border-amber-500 tactile-press outline-none cursor-pointer elev-tile"
          >
            <div className="w-12 h-12 bg-amber-500/10 dark:bg-amber-500/20 text-amber-600 dark:text-amber-400 rounded-xl flex items-center justify-center shrink-0">
              <CalendarDays className="w-6 h-6" />
            </div>
            <div className="text-right flex-1">
              <p className="font-black text-slate-900 dark:text-white text-base">تقرير شهري</p>
              <p className="text-xs font-bold text-slate-400 dark:text-slate-500">إجمالي إيرادات آخر ٣٠ يوم</p>
            </div>
          </button>
        </div>
      )}

      {/* ── MONTHLY: one big revenue number ────────────────────────── */}
      {viewMode === 'monthly' && (
        <div className="flex-1 overflow-y-auto p-4 flex flex-col items-center justify-center">
          {monthlyLoading ? (
            <div className="flex flex-col items-center gap-4" role="status">
              <div className="w-10 h-10 border-4 border-amber-500 border-t-transparent rounded-full animate-spin" />
              <p className="text-slate-500 dark:text-slate-400 font-bold text-sm">بيتجمّع التقرير الشهري...</p>
            </div>
          ) : monthlyError ? (
            <div className="rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-5 py-8 text-center max-w-sm">
              <AlertTriangle className="mx-auto h-10 w-10 text-rose-500" aria-hidden="true" />
              <p className="mt-3 font-bold text-rose-700 dark:text-rose-300">مش قادرين نحمّل التقرير الشهري.</p>
              <button
                onClick={() => setViewMode('initial')}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-black text-white cursor-pointer"
              >
                حاول تاني
              </button>
            </div>
          ) : monthlyDaysWithData === 0 ? (
            <div className="text-center max-w-sm">
              <div className="w-16 h-16 bg-slate-100 dark:bg-slate-800 rounded-full flex items-center justify-center mx-auto mb-4">
                <TrendingUp className="w-8 h-8 text-slate-300 dark:text-slate-600" />
              </div>
              <p className="font-black text-slate-500 dark:text-slate-400 text-base mb-1">مفيش بيانات كافية</p>
              <p className="text-xs font-bold text-slate-400 dark:text-slate-500">التقرير الشهري بيظهر لما يكون عندك حركات على الأقل يوم واحد خلال آخر ٣٠ يوم.</p>
            </div>
          ) : (
            <div className="text-center w-full max-w-sm">
              <p className="text-sm font-bold text-slate-400 dark:text-slate-500 mb-2">إجمالي الإيرادات — آخر ٣٠ يوم</p>
              <div className="flex items-baseline justify-center gap-2 font-mono leading-none">
                <span className="text-5xl sm:text-6xl font-black text-slate-900 dark:text-white">
                  {formatArabicDigits(monthlyRevenue ?? 0)}
                </span>
                <span className="text-lg font-black text-slate-400">ج.م</span>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── DAILY: the existing reports UI (revenue, departures) ── */}
      {viewMode === 'daily' && (
        <>
          {/* Main Content Area */}
          <div className="flex-1 overflow-y-auto p-4 space-y-4 custom-scrollbar stable-scrollbar pb-10 bg-slate-50/50 dark:bg-slate-950/20">
            {isInitialLoad ? (
              <div className="space-y-4" aria-label="بيتحمل التقرير">
                <div className="h-20 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
                <div className="grid grid-cols-2 gap-3.5">
                  <div className="h-24 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
                  <div className="h-24 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
                </div>
                <div className="h-32 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
              </div>
            ) : hasError ? (
              <div className="rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-5 py-8 text-center">
                <AlertTriangle className="mx-auto h-10 w-10 text-rose-500" aria-hidden="true" />
                <p className="mt-3 font-bold text-rose-700 dark:text-rose-300">مش قادرين نحمّل التقارير دلوقتي.</p>
                <p className="mt-1 text-xs text-rose-600/80 dark:text-rose-400/80">جرّب تحديث الصفحة تاني.</p>
                <button
                  onClick={() => setViewMode('initial')}
                  className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-black text-white cursor-pointer"
                >
                  حاول تاني
                </button>
              </div>
            ) : (
              <>
                {(() => {
                  const freshSummaryAvailable = isFreshGarageDashboardSummary(dashboardSummary) && !!dashboardSummary.report;
                  const noticeState = pickReportsNoticeState(freshSummaryAvailable);
                  if (noticeState === 'fresh_summary') {
                    return (
                      <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs font-semibold leading-relaxed text-amber-800 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-300">
                        الإحصاءات اليومية محسوبة من ملخص موثوق ومحدث مباشرة مع كل عملية خروج.
                      </p>
                    );
                  }
                  // PR E: the fallback reads ONE authoritative doc (the day's
                  // daily_stats) — never a truncated feed, so the old "might
                  // be incomplete" warning state is gone entirely.
                  return (
                    <p className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-semibold leading-relaxed text-slate-600 dark:border-slate-800 dark:bg-slate-900/40 dark:text-slate-400">
                      الإحصائيات محسوبة من سجل حركة اليوم الموثق. الملخص المحدَّث مباشرة مش متاح دلوقتي.
                    </p>
                  );
                })()}

                {/* Row 1: Grid metrics — two presentational tiles.
                    Physics pass (2026-12-01): the tiles arrive with a
                    capped stagger — pure CSS via .arrive-group, the cards
                    themselves animate directly (no wrapper divs, grid
                    layout untouched). */}
                <div className="grid grid-cols-2 gap-3.5 arrive-group">
                  <GarageReportStatCard
                    variant="revenue"
                    value={stats.todayRevenue}
                  />
                  <GarageReportStatCard
                    variant="departures"
                    value={stats.totalExited}
                    sublabel={
                      <>ساعة: {formatArabicDigits(stats.hourlyExited)} • مبيت: {formatArabicDigits(stats.overnightExited)}</>
                    }
                  />
                </div>
              </>
            )}
          </div>
        </>
      )}
    </FullScreenSheet>
  );
});
