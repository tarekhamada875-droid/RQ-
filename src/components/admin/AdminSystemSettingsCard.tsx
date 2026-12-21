/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState } from 'react';
import { adminSystemConfigService } from '../../services/adminSystemConfigService';
import { useSystemConfig } from '../../hooks/useSystemConfig';
import { useToast } from '../../hooks/toast';

/**
 * Admin-only system settings: the payment wallet number and the admin
 * contact phone that garage owners see on the packages page renewal
 * instructions. Both are stored in system config, so the admin can change
 * them here without any app update — garages receive them automatically.
 */
export const AdminSystemSettingsCard = () => {
  const config = useSystemConfig();
  const { showToast } = useToast();
  const [wallet, setWallet] = useState('');
  const [phone, setPhone] = useState('');
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    setWallet(config?.paymentWalletNumber ?? '');
    setPhone(config?.supportPhone ?? '');
  }, [config]);

  const save = async () => {
    if (isSaving) return;
    setIsSaving(true);
    try {
      await adminSystemConfigService.updateSystemConfig({
        paymentWalletNumber: wallet.trim(),
        supportPhone: phone.trim(),
      });
      showToast('تم حفظ إعدادات النظام', 'success');
    } catch {
      showToast('تعذر حفظ الإعدادات — حاول مرة أخرى', 'error');
    } finally {
      setIsSaving(false);
    }
  };

  const inputClass =
    'mt-1 w-full rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2.5 text-sm font-bold text-slate-900 dark:text-white outline-none focus:ring-1 focus:ring-slate-900 dark:focus:ring-amber-400';

  return (
    <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 p-5 rounded-2xl">
      <h3 className="font-black text-slate-900 dark:text-white text-base">{'إعدادات النظام'}</h3>
      <p className="text-xs text-slate-500 dark:text-slate-400 font-bold mt-1 mb-4">
        {'رقم المحفظة ورقم الهاتف يظهران للجراجات في صفحة الباقات ضمن تعليمات التجديد.'}
      </p>
      <div className="space-y-3">
        <label className="block">
          <span className="text-xs font-black text-slate-600 dark:text-slate-300">{'رقم المحفظة'}</span>
          <input
            type="text"
            inputMode="tel"
            dir="ltr"
            value={wallet}
            onChange={(event) => setWallet(event.target.value)}
            placeholder="01xxxxxxxxx"
            className={`${inputClass} text-left`}
            aria-label="رقم المحفظة"
          />
        </label>
        <label className="block">
          <span className="text-xs font-black text-slate-600 dark:text-slate-300">{'رقم هاتف الأدمن'}</span>
          <input
            type="text"
            inputMode="tel"
            dir="ltr"
            value={phone}
            onChange={(event) => setPhone(event.target.value)}
            placeholder="01xxxxxxxxx"
            className={`${inputClass} text-left`}
            aria-label="رقم هاتف الأدمن"
          />
        </label>
      </div>
      <button
        type="button"
        onClick={() => void save()}
        disabled={isSaving}
        className="mt-4 w-full min-h-11 rounded-xl bg-slate-900 dark:bg-amber-400 text-white dark:text-slate-950 font-black text-sm outline-none disabled:opacity-60"
      >
        {isSaving ? 'جاري الحفظ...' : 'حفظ الإعدادات'}
      </button>
    </div>
  );
};
