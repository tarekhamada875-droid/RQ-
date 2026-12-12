/**
 * PR K — public invite status page (issue #1080).
 *
 * Reachable at `/#/invite-status`. No login required. Lets a visitor look
 * up their pending garage-creation request by phone and see one of three
 * outcomes: pending / approved / rejected. No PIN is displayed here (the
 * PIN was shown exactly once on the landing page right after submission).
 *
 * Styling mirrors InviteLanding.
 */

import React, { useState } from 'react';
import { ChevronRight, Search, Clock, CheckCircle2, XCircle } from 'lucide-react';
import { inviteService } from '../../services/inviteService';
import { normalizeDigits } from '../../utils/plates';
import { Spinner } from '../ui/Spinner';

type StatusResult =
  | { kind: 'pending'; message: string }
  | { kind: 'approved'; message: string }
  | { kind: 'rejected'; message: string };

// Tailwind v4 JIT only picks up complete class names from source. Dynamic
// `bg-${accent}-50` patterns never get scanned, so we keep one fully-spelled
// class string per status kind.
const STATUS_STYLES: Record<StatusResult['kind'], { wrapper: string; icon: string; text: string; Icon: React.FC<{ className?: string }> }> = {
  pending: {
    wrapper: 'bg-amber-50 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900/60',
    icon: 'bg-amber-500/15 text-amber-600 dark:text-amber-400',
    text: 'text-amber-700 dark:text-amber-300',
    Icon: Clock,
  },
  approved: {
    wrapper: 'bg-emerald-50 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/60',
    icon: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400',
    text: 'text-emerald-700 dark:text-emerald-300',
    Icon: CheckCircle2,
  },
  rejected: {
    wrapper: 'bg-rose-50 dark:bg-rose-950/30 border-rose-200 dark:border-rose-900/60',
    icon: 'bg-rose-500/15 text-rose-600 dark:text-rose-400',
    text: 'text-rose-700 dark:text-rose-300',
    Icon: XCircle,
  },
};

function goToLandingPage(): void {
  if (typeof window === 'undefined') return;
  window.location.hash = '#/invite';
}

export const InviteStatus: React.FC = () => {
  const [phone, setPhone] = useState('');
  const [isChecking, setIsChecking] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [result, setResult] = useState<StatusResult | null>(null);

  const sanitizeNumeric = (val: string) => normalizeDigits(val).replace(/[^\d]/g, '');

  const handleCheck = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isChecking) return;
    setErrorMessage(null);
    setResult(null);

    const cleanPhone = sanitizeNumeric(phone);
    if (cleanPhone.length < 8) {
      setErrorMessage('أدخل رقم هاتف صحيح');
      return;
    }

    setIsChecking(true);
    const res = await inviteService.getStatus(cleanPhone);
    setIsChecking(false);

    if (res.success && res.status) {
      const message = res.message || (res.status === 'approved'
        ? 'تمت الموافقة — يمكنك تسجيل الدخول برقمك السري'
        : res.status === 'rejected'
          ? 'لم تتم الموافقة — تواصل مع الإدارة'
          : 'طلبك قيد المراجعة');
      setResult({
        kind: res.status as StatusResult['kind'],
        message,
      });
    } else {
      // NOT_FOUND is the most common non-success case — surface a friendly
      // Arabic message rather than the raw machine code.
      const errCode = (res as any).code;
      if (errCode === 'NOT_FOUND') {
        setErrorMessage('لا يوجد طلب مرتبط بهذا الرقم');
      } else {
        setErrorMessage(res.error || 'حدث خطأ، حاول مرة أخرى');
      }
    }
  };

  return (
    <div
      className="min-h-screen w-full bg-[#faf9f6] dark:bg-slate-950 flex flex-col items-center justify-center p-4 sm:p-8 md:p-12 font-sans relative overflow-hidden"
      dir="rtl"
    >
      <div className="relative bg-white dark:bg-slate-900 w-full max-w-sm sm:max-w-md md:max-w-lg rounded-2xl pt-6 pb-8 sm:pt-8 sm:pb-10 px-5 sm:px-8 border border-slate-100 dark:border-slate-800/80 elev-panel overflow-hidden">
        {/* Header */}
        <div className="mb-5 sm:mb-6 text-center">
          <div className="inline-flex w-12 h-12 bg-amber-500/10 dark:bg-amber-500/15 rounded-2xl items-center justify-center text-amber-600 dark:text-amber-400 mb-3">
            <Search className="w-6 h-6" />
          </div>
          <h1 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white leading-tight">
            حالة طلب الانضمام
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 font-bold mt-1.5">
            أدخل رقم هاتفك لمعرفة حالة طلبك
          </p>
        </div>

        <form onSubmit={handleCheck} className="space-y-4">
          {errorMessage && (
            <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 rounded-xl text-rose-600 dark:text-rose-400 text-xs font-bold text-center">
              {errorMessage}
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="status-phone" className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
              رقم الهاتف
            </label>
            <input
              id="status-phone"
              type="tel"
              inputMode="numeric"
              dir="ltr"
              value={phone}
              onChange={(e) => setPhone(sanitizeNumeric(e.target.value))}
              placeholder="01xxxxxxxxx"
              required
              disabled={isChecking}
              className="w-full p-3.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-amber-500 dark:focus:border-amber-500 outline-none font-mono font-bold tracking-wider text-left disabled:opacity-60"
            />
          </div>

          <button
            type="submit"
            disabled={isChecking}
            className="w-full bg-amber-500 hover:bg-amber-600 text-white py-3.5 sm:py-4 rounded-xl font-bold text-base sm:text-lg disabled:opacity-50 disabled:grayscale flex items-center justify-center gap-2 mt-2 outline-none shadow-sm"
          >
            {isChecking ? (
              <span className="flex items-center gap-2">
                <Spinner className="w-5 h-5 border-current" />
                <span className="text-sm sm:text-base font-bold">جاري التحقق...</span>
              </span>
            ) : (
              <span className="flex items-center gap-2">
                <span>تحقق من الحالة</span>
                <ChevronRight className="w-5 h-5 rotate-180" />
              </span>
            )}
          </button>
        </form>

        {result && (() => {
          const style = STATUS_STYLES[result.kind];
          const Icon = style.Icon;
          return (
            <div className={`mt-5 p-4 rounded-2xl border text-center space-y-2 ${style.wrapper}`}>
              <div className={`inline-flex w-10 h-10 rounded-xl items-center justify-center ${style.icon}`}>
                <Icon className="w-5 h-5" />
              </div>
              <p className={`text-sm font-bold leading-snug ${style.text}`}>
                {result.message}
              </p>
            </div>
          );
        })()}

        <div className="text-center pt-5">
          <button
            type="button"
            onClick={goToLandingPage}
            className="text-xs font-bold text-amber-600 dark:text-amber-400 hover:underline"
          >
            العودة لصفحة الانضمام
          </button>
        </div>
      </div>

      {/* Brand footer — matches LoginView */}
      <div className="absolute bottom-4 left-0 right-0 flex items-center justify-center gap-3 select-none text-slate-400 dark:text-slate-500 font-bold text-[10px] tracking-wider uppercase">
        <div className="h-[1px] w-8 bg-gradient-to-l from-transparent to-slate-200 dark:to-slate-800" />
        <span className="brand-shimmer-text">أرق لتطوير البرمجيات</span>
        <div className="h-[1px] w-8 bg-gradient-to-r from-transparent to-slate-200 dark:to-slate-800" />
      </div>
    </div>
  );
};

export default InviteStatus;
