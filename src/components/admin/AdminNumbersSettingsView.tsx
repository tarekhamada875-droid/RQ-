/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useRef, useState, type FormEvent } from 'react';
import { ChevronRight } from 'lucide-react';
import { adminSystemConfigService } from '../../services/adminSystemConfigService';
import { useSystemConfig } from '../../hooks/useSystemConfig';
import { useToast } from '../../hooks/toast';
import { normalizePhone } from '../../utils/plates';
import { PAYMENT_WALLET_NUMBER_MAX_LENGTH } from '../../../shared/domain/limits';
import { ApiError } from '../../api/apiClient';
import { classifyApiFailure, getApiFailureReference } from '../../utils/apiFailure';

interface AdminNumbersSettingsViewProps {
  onCancel: () => void;
}

const getSaveErrorMessage = (error: unknown): string => {
  const failure = classifyApiFailure(error);
  const reference = getApiFailureReference(error);
  if (failure === 'network') return 'تعذر الاتصال بالخادم. تحقق من اتصالك بالإنترنت.';
  if (failure === 'timeout') return 'انتهت مهلة الحفظ. حاول مرة أخرى.';
  if (failure === 'server') {
    const suffix = reference ? ` (${'رقم التتبع'}: ${reference})` : '';
    return `حدث خطأ في الخادم أثناء الحفظ${suffix}`;
  }
  if (error instanceof ApiError) {
    if (error.code === 'INVALID_PAYMENT_WALLET_NUMBER') return 'رقم المحفظة غير صالح.';
    if (error.message.includes('FORBIDDEN') || error.message.includes('UNAUTHORIZED') || error.message.includes('SESSION_')) {
      return 'انتهت الجلسة، يرجى تسجيل الدخول مجدداً.';
    }
  }
  return 'تعذر حفظ الإعدادات — حاول مرة أخرى.';
};

/**
 * The admin's wallet-number settings (owner decision 2027-01 simplified this
 * screen): the payment wallet is the only contact number the renewal flow
 * needs — a garage owner transfers to it and sends the payment request
 * straight to the admin panel. The old support-phone field is gone from the
 * client; the stored system-config column stays untouched on the server.
 */
export const AdminNumbersSettingsView = ({ onCancel }: AdminNumbersSettingsViewProps) => {
  const config = useSystemConfig();
  const { showToast } = useToast();
  const [wallet, setWallet] = useState('');
  const [isSaving, setIsSaving] = useState(false);
  const [error, setError] = useState('');
  const [success, setSuccess] = useState('');
  const dirtyRef = useRef(false);

  useEffect(() => {
    if (!dirtyRef.current) {
      setWallet(config?.paymentWalletNumber ?? '');
    }
  }, [config]);

  const updateWallet = (value: string) => {
    dirtyRef.current = true;
    setWallet(normalizePhone(value));
    setError('');
    setSuccess('');
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (isSaving) return;

    const cleanWallet = normalizePhone(wallet);
    if (cleanWallet.length > PAYMENT_WALLET_NUMBER_MAX_LENGTH) {
      setError('رقم المحفظة طويل جداً.');
      return;
    }

    setIsSaving(true);
    setError('');
    setSuccess('');
    try {
      await adminSystemConfigService.updateSystemConfig({
        paymentWalletNumber: cleanWallet,
      });
      dirtyRef.current = false;
      setWallet(cleanWallet);
      const message = 'تم حفظ رقم المحفظة بنجاح.';
      setSuccess(message);
      showToast(message, 'success');
    } catch (saveError) {
      const message = getSaveErrorMessage(saveError);
      setError(message);
      showToast(message, 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const inputClass =
    'mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2.5 text-sm font-bold text-slate-900 dark:text-white outline-none focus:ring-1 focus:ring-slate-900 dark:focus:ring-[#4ADE80]';

  return (
    <div className="max-w-2xl mx-auto font-sans">
      <div className="mb-4 flex items-center gap-3">
        <button
          type="button"
          onClick={onCancel}
          className="w-10 h-10 bg-slate-900 dark:bg-[#4ADE80] text-[#4ADE80] dark:text-slate-950 rounded-xl flex items-center justify-center outline-none shrink-0"
          aria-label="الرجوع"
          title="رجوع"
        >
          <ChevronRight className="w-5 h-5 text-[#4ADE80] dark:text-slate-950 stroke-[3]" />
        </button>
        <div>
          <h2 className="text-xl font-black text-slate-900 dark:text-white">{'رقم محفظة التحصيل'}</h2>
          <p className="text-xs text-slate-500 dark:text-slate-400 font-bold mt-1">
            {'الرقم اللي بيحوّل له صاحب الجراج مبلغ الباقة، وبيظهر له في صفحة الباقات.'}
          </p>
        </div>
      </div>

      <form onSubmit={save} className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 rounded-2xl space-y-4">
        <label className="block">
          <span className="text-xs font-black text-slate-600 dark:text-slate-300">{'رقم المحفظة'}</span>
          <input
            type="text"
            inputMode="tel"
            dir="ltr"
            value={wallet}
            onChange={(event) => updateWallet(event.target.value)}
            placeholder="01xxxxxxxxx"
            maxLength={PAYMENT_WALLET_NUMBER_MAX_LENGTH}
            className={`${inputClass} text-left`}
            aria-label="رقم المحفظة"
            autoComplete="off"
          />
        </label>
        {error && <p role="alert" className="text-sm font-bold text-rose-600 dark:text-rose-400">{error}</p>}
        {success && <p role="status" className="text-sm font-bold text-emerald-600 dark:text-emerald-400">{success}</p>}
        <button
          type="submit"
          disabled={isSaving}
          className="w-full min-h-11 rounded-xl bg-slate-900 dark:bg-[#4ADE80] text-white dark:text-slate-950 font-black text-sm outline-none disabled:opacity-60"
        >
          {isSaving ? 'جاري الحفظ...' : 'حفظ رقم المحفظة'}
        </button>
      </form>
    </div>
  );
};
