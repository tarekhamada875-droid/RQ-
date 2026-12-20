import { useState, useMemo, memo, useEffect } from 'react';
import {
  ChevronRight,
  AlertTriangle,
  Calendar,
  CalendarDays,
  TrendingUp,
} from 'lucide-react';
import { FullScreenSheet } from '../ui/FullScreenSheet';
import { Garage } from '../../types';
import { formatArabicDigits } from '../../utils/plates';
import { GarageReportStatCard } from './reports/GarageReportStatCard';
import { getNotebook } from '../../offline/notebookInstance';
import { notebookDailyReport, notebookMonthlyReport } from '../../offline/notebookReports';

interface GarageReportsViewProps {
  garage: Garage;
  onClose: () => void;
}

// One page, both reports: the daily report and the 30-day monthly total are
// rendered together in a single scrollable column — no chooser cards and no
// separate subpages. The back button closes the page directly.
export const GarageReportsView = memo(({
  garage,
  onClose,
}: GarageReportsViewProps) => {
  // ── Daily report state ─────────────────────────────────────────────
  // PR E (wiring audit): the fallback stats come from ONE daily_stats doc
  // read (the same doc the Worker summary serves), not from an activity-log
  // listener — the check-out route no longer writes check_out activity logs.
  // The old localGarage mirror state (written, never read) is retired too.
  const [fallbackStats, setFallbackStats] = useState<GarageReportFallbackStats | null>(null);
  const [isInitialLoad, setIsInitialLoad] = useState(true);

interface GarageReportFallbackStats {
  totalExited: number;
  hourlyExited: number;
  overnightExited: number;
  todayRevenue: number;
}

  // ── Monthly report state ───────────────────────────────────────────
  const [monthlyRevenue, setMonthlyRevenue] = useState<number | null>(null);
  const [monthlyLoading, setMonthlyLoading] = useState(false);
  const [monthlyError, setMonthlyError] = useState(false);
  const [monthlyDaysWithData, setMonthlyDaysWithData] = useState(0);
  const [monthlyRetry, setMonthlyRetry] = useState(0);

  const useNotebookReports = true as const;

  useEffect(() => {
    if (!garage?.id) return;
    let active = true;
    setIsInitialLoad(true);
    void getNotebook().then((storage) => notebookDailyReport(storage)).then((report) => {
      if (!active) return;
      setFallbackStats({
        totalExited: report.totalExited,
        hourlyExited: report.hourlyExited,
        overnightExited: report.overnightExited,
        todayRevenue: report.todayRevenue
      });
      setIsInitialLoad(false);
    });
    return () => { active = false; };
  }, [garage?.id]);

  // ── Monthly report: fetch 30-day revenue from daily_stats ──────────
  useEffect(() => {
    if (!garage?.id) return;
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
  }, [garage?.id, useNotebookReports, monthlyRetry]);

  // ── Daily stats computation ────────────────────────────────────────
  const stats = useMemo(() => fallbackStats ?? { totalExited: 0, hourlyExited: 0, overnightExited: 0, todayRevenue: 0 }, [fallbackStats]);

  // ────────────────────────────────────────────────────────────────────
  //  RENDER
  // ────────────────────────────────────────────────────────────────────

  return (
    <FullScreenSheet className="select-none">
      {/* Header */}
      <header className="relative bg-[#faf9f6] dark:bg-slate-900 border-b border-slate-200 dark:border-slate-800 px-4 sm:px-6 py-3.5 z-40 w-full shrink-0">
        <div className="max-w-2xl mx-auto flex items-center gap-3 w-full">
          <button
            onClick={onClose}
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

      {/* Both reports in one scrollable page */}
      <div className="flex-1 overflow-y-auto p-4 space-y-6 custom-scrollbar stable-scrollbar pb-10 bg-slate-50/50 dark:bg-slate-950/20">
        {/* ── DAILY: revenue and departures for today ──────────────── */}
        <section aria-label="تقرير اليوم">
          <div className="flex items-center gap-2 mb-3">
            <Calendar className="w-5 h-5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <h2 className="font-black text-slate-900 dark:text-white text-base">تقرير اليوم</h2>
          </div>
          {isInitialLoad ? (
            <div className="space-y-4" aria-label="بيتحمل التقرير">
              <div className="grid grid-cols-2 gap-3.5">
                <div className="h-24 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
                <div className="h-24 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900" />
              </div>
            </div>
          ) : (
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
          )}
        </section>

        {/* ── MONTHLY: one big revenue number for the last 30 days ── */}
        <section aria-label="تقرير شهري">
          <div className="flex items-center gap-2 mb-3">
            <CalendarDays className="w-5 h-5 text-amber-600 dark:text-amber-400" aria-hidden="true" />
            <h2 className="font-black text-slate-900 dark:text-white text-base">تقرير شهري</h2>
          </div>
          {monthlyLoading ? (
            <div className="flex flex-col items-center gap-4 py-6" role="status">
              <div className="w-10 h-10 border-4 border-amber-500 border-t-transparent rounded-full animate-spin" />
              <p className="text-slate-500 dark:text-slate-400 font-bold text-sm">بيتجمّع التقرير الشهري...</p>
            </div>
          ) : monthlyError ? (
            <div className="rounded-2xl border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30 px-5 py-8 text-center max-w-sm mx-auto">
              <AlertTriangle className="mx-auto h-10 w-10 text-rose-500" aria-hidden="true" />
              <p className="mt-3 font-bold text-rose-700 dark:text-rose-300">مش قادرين نحمّل التقرير الشهري.</p>
              <button
                onClick={() => setMonthlyRetry((attempt) => attempt + 1)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-4 py-2 text-xs font-black text-white cursor-pointer"
              >
                حاول تاني
              </button>
            </div>
          ) : monthlyDaysWithData === 0 ? (
            <div className="text-center max-w-sm mx-auto py-4">
              <div className="w-16 h-16 bg-slate-100 dark:bg-slate-800 rounded-full flex items-center justify-center mx-auto mb-4">
                <TrendingUp className="w-8 h-8 text-slate-300 dark:text-slate-600" />
              </div>
              <p className="font-black text-slate-500 dark:text-slate-400 text-base mb-1">مفيش بيانات كافية</p>
              <p className="text-xs font-bold text-slate-400 dark:text-slate-500">التقرير الشهري بيظهر لما يكون عندك حركات على الأقل يوم واحد خلال آخر ٣٠ يوم.</p>
            </div>
          ) : (
            <div className="text-center w-full max-w-sm mx-auto py-2">
              <p className="text-sm font-bold text-slate-400 dark:text-slate-500 mb-2">إجمالي الإيرادات — آخر ٣٠ يوم</p>
              <div className="flex items-baseline justify-center gap-2 font-mono leading-none">
                <span className="text-5xl sm:text-6xl font-black text-slate-900 dark:text-white">
                  {formatArabicDigits(monthlyRevenue ?? 0)}
                </span>
                <span className="text-lg font-black text-slate-400">ج.م</span>
              </div>
            </div>
          )}
        </section>
      </div>
    </FullScreenSheet>
  );
});
