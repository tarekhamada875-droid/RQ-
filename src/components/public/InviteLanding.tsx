/**
 * PR K — public invite landing page (issue #1080).
 *
 * Reachable at `/#/invite?ref=<garageId>`. No login required. Submits a
 * garage-creation request through inviteService.submitRequest; on success
 * the server-generated PIN is shown EXACTLY ONCE alongside the Arabic
 * save-it warning, then a button lets the visitor jump to the status page.
 *
 * Styling mirrors LoginView: bg-[#faf9f6] / dark:bg-slate-950 outer, white
 * panel with elev-panel depth, amber primary button.
 */

import React, { useMemo, useState } from 'react';
import { ChevronLeft, AlertTriangle, CheckCircle2, KeyRound } from 'lucide-react';
import { inviteService } from '../../services/inviteService';
import { normalizeDigits } from '../../utils/plates';
import { Spinner } from '../ui/Spinner';

// Map the server's machine error codes to Arabic user messages. The
// server can also surface a free-text `error` field; that is shown as-is
// when no code matches.
const ERROR_MESSAGES: Record<string, string> = {
  GARAGE_NAME_TAKEN: 'اسم الجراج مستخدم بالفعل',
  PHONE_ALREADY_TAKEN: 'رقم الهاتف مستخدم بالفعل',
  REQUEST_ALREADY_PENDING: 'لديك طلب قيد المراجعة بالفعل',
  RATE_LIMIT_EXCEEDED: 'تم تجاوز حد الطلبات، حاول لاحقاً',
  INVALID_PHONE: 'رقم الهاتف غير صحيح',
  INVALID_RATES: 'يجب إدخال سعر الساعة أو سعر المبيت على الأقل',
  PIN_GENERATION_FAILED: 'تعذّر توليد رقم سري، حاول مرة أخرى',
};

function readRefParam(): string | null {
  if (typeof window === 'undefined') return null;
  // The app uses hash routing, so `?ref=` typically lives inside
  // window.location.hash (e.g. `/#/invite?ref=abc`). Support the regular
  // query string too in case the URL is opened without the hash.
  const fromHash = new URLSearchParams(
    (window.location.hash || '').split('?')[1] || ''
  ).get('ref');
  if (fromHash) return fromHash.trim() || null;
  const fromSearch = new URLSearchParams(window.location.search || '').get('ref');
  return fromSearch ? fromSearch.trim() || null : null;
}

function goToStatusPage(): void {
  if (typeof window === 'undefined') return;
  window.location.hash = '#/invite-status';
}

export const InviteLanding: React.FC = () => {
  const ref = useMemo(readRefParam, []);

  const [name, setName] = useState('');
  const [phone, setPhone] = useState('');
  const [hourlyRate, setHourlyRate] = useState('10');
  const [overnightRate, setOvernightRate] = useState('40');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successPin, setSuccessPin] = useState<string | null>(null);
  const [successWarning, setSuccessWarning] = useState<string | null>(null);

  const sanitizeNumeric = (val: string) => normalizeDigits(val).replace(/[^\d]/g, '');

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setErrorMessage(null);

    const trimmedName = name.trim();
    const cleanPhone = sanitizeNumeric(phone);
    const hourlyNum = Number(hourlyRate) || 0;
    const overnightNum = Number(overnightRate) || 0;

    if (trimmedName.length < 2) {
      setErrorMessage('أدخل اسم الجراج');
      return;
    }
    if (cleanPhone.length < 8) {
      setErrorMessage('أدخل رقم هاتف صحيح');
      return;
    }
    if (hourlyNum <= 0 && overnightNum <= 0) {
      setErrorMessage('يجب إدخال سعر الساعة أو سعر المبيت على الأقل');
      return;
    }

    setIsSubmitting(true);
    const result = await inviteService.submitRequest({
      name: trimmedName,
      phone: cleanPhone,
      hourlyRate: hourlyNum,
      overnightRate: overnightNum,
      ref: ref || undefined,
    });
    setIsSubmitting(false);

    if (result.success && result.pin) {
      setSuccessPin(result.pin);
      setSuccessWarning(result.warning || 'صوّره الآن، لن يظهر مرة أخرى');
    } else {
      // Map machine code → Arabic message. The service catch block
      // surfaces err.message which is already the server's Arabic error
      // text for ApiError envelopes; for code-bearing failures we look up
      // ERROR_MESSAGES first, then fall back to the message itself.
      const code = (result as any).code;
      const mapped = code ? ERROR_MESSAGES[code] : undefined;
      setErrorMessage(mapped || result.error || 'حدث خطأ، حاول مرة أخرى');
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
            <KeyRound className="w-6 h-6" />
          </div>
          <h1 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white leading-tight">
            انضم كصاحب جراج
          </h1>
          <p className="text-xs sm:text-sm text-slate-500 dark:text-slate-400 font-bold mt-1.5">
            املأ البيانات وسيتواصل معك فريق الإدارة
          </p>
        </div>

        {ref && (
          <div className="mb-5 px-3 py-2 bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900/50 rounded-xl text-center">
            <span className="text-[11px] sm:text-xs font-bold text-amber-700 dark:text-amber-300">
              تمت دعوتك بواسطة جراج آخر
            </span>
          </div>
        )}

        {successPin ? (
          <div className="space-y-5">
            <div className="text-center space-y-3">
              <div className="inline-flex w-12 h-12 bg-emerald-500/10 dark:bg-emerald-500/15 rounded-2xl items-center justify-center text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="w-6 h-6" />
              </div>
              <h2 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                تم استلام طلبك بنجاح
              </h2>
              <p className="text-xs text-slate-500 dark:text-slate-400 font-bold">
                احفظ الرقم السري التالي — ستحتاجه لتسجيل الدخول بعد الموافقة
              </p>
            </div>

            <div className="bg-amber-50 dark:bg-amber-950/30 border-2 border-dashed border-amber-400 dark:border-amber-700/60 rounded-2xl p-5 text-center" dir="ltr">
              <div className="text-[11px] text-amber-700 dark:text-amber-300 font-bold uppercase tracking-wider mb-1" dir="rtl">
                الرقم السري
              </div>
              <div className="font-mono font-black text-3xl sm:text-4xl text-amber-700 dark:text-amber-300 tracking-[0.3em]">
                {successPin}
              </div>
            </div>

            <div className="flex items-start gap-2 p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 rounded-xl">
              <AlertTriangle className="w-4 h-4 text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
              <p className="text-xs font-bold text-rose-700 dark:text-rose-300 leading-snug">
                {successWarning || 'صوّره الآن، لن يظهر مرة أخرى'}
              </p>
            </div>

            <button
              type="button"
              onClick={goToStatusPage}
              className="w-full bg-amber-500 hover:bg-amber-600 text-white py-3.5 sm:py-4 rounded-xl font-bold text-base sm:text-lg flex items-center justify-center gap-2 outline-none shadow-sm disabled:opacity-50"
            >
              <span>تحقق من حالة طلبك</span>
              <ChevronLeft className="w-5 h-5 rotate-180" />
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-4">
            {errorMessage && (
              <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-900/60 rounded-xl text-rose-600 dark:text-rose-400 text-xs font-bold text-center">
                {errorMessage}
              </div>
            )}

            {/* Garage name */}
            <div className="space-y-1.5">
              <label htmlFor="invite-name" className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
                اسم الجراج
              </label>
              <input
                id="invite-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="اسم الجراج..."
                required
                disabled={isSubmitting}
                className="w-full p-3.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 font-bold focus:border-amber-500 dark:focus:border-amber-500 outline-none text-base disabled:opacity-60"
              />
            </div>

            {/* Phone */}
            <div className="space-y-1.5">
              <label htmlFor="invite-phone" className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
                رقم الهاتف
              </label>
              <input
                id="invite-phone"
                type="tel"
                inputMode="numeric"
                dir="ltr"
                value={phone}
                onChange={(e) => setPhone(sanitizeNumeric(e.target.value))}
                placeholder="01xxxxxxxxx"
                required
                disabled={isSubmitting}
                className="w-full p-3.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:border-amber-500 dark:focus:border-amber-500 outline-none font-mono font-bold tracking-wider text-left disabled:opacity-60"
              />
            </div>

            {/* Rates */}
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-1.5">
                <label htmlFor="invite-hourly" className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
                  سعر الساعة
                </label>
                <input
                  id="invite-hourly"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={hourlyRate}
                  onChange={(e) => setHourlyRate(sanitizeNumeric(e.target.value))}
                  disabled={isSubmitting}
                  className="w-full p-3.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white focus:border-amber-500 dark:focus:border-amber-500 outline-none font-bold text-base disabled:opacity-60"
                />
              </div>
              <div className="space-y-1.5">
                <label htmlFor="invite-overnight" className="text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider block">
                  سعر المبيت
                </label>
                <input
                  id="invite-overnight"
                  type="number"
                  inputMode="numeric"
                  min={0}
                  step={1}
                  value={overnightRate}
                  onChange={(e) => setOvernightRate(sanitizeNumeric(e.target.value))}
                  disabled={isSubmitting}
                  className="w-full p-3.5 bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl text-slate-900 dark:text-white focus:border-amber-500 dark:focus:border-amber-500 outline-none font-bold text-base disabled:opacity-60"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={isSubmitting}
              className="w-full bg-amber-500 hover:bg-amber-600 text-white py-3.5 sm:py-4 rounded-xl font-bold text-base sm:text-lg disabled:opacity-50 disabled:grayscale flex items-center justify-center mt-2 outline-none shadow-sm"
            >
              {isSubmitting ? (
                <span className="flex items-center gap-2">
                  <Spinner className="w-5 h-5 border-current" />
                  <span className="text-sm sm:text-base font-bold">جاري الإرسال...</span>
                </span>
              ) : (
                <span>إرسال الطلب</span>
              )}
            </button>

            <div className="text-center pt-1">
              <button
                type="button"
                onClick={goToStatusPage}
                className="text-xs font-bold text-amber-600 dark:text-amber-400 hover:underline"
              >
                تحقق من حالة طلبك
              </button>
            </div>
          </form>
        )}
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

export default InviteLanding;
