/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useState } from 'react';
import { CalendarClock, Loader2, PackagePlus } from 'lucide-react';
import { Garage } from '../../../types';
import { safeDate } from '../../../utils/dates';
import { formatNumberEn } from '../../../utils/money';
import { adminBillingService, type PackageDefLike } from '../../../services/adminBillingService';
import { ConfirmDialog } from '../../ui/ConfirmDialog';
import { useToast } from '../../../hooks/toast';

interface AdminGaragePackageChargeProps {
  garage: Garage;
  /** Called after a successful activation with the server's updated package fields. */
  onCharged: (updated: { packageEndsAt: number; packageId: string; packageName: string }) => void;
}

interface ActivateResult {
  packageEndsAt: number;
  daysRemaining: number;
  packageName: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

/**
 * Admin walk-in sale: charge a catalog package onto this garage directly.
 * Stacks days on top of whatever remains (server: nextPackageExpiry), so an
 * early renewal never throws away paid days. Every tap sends a fresh
 * idempotency key — a double-tap can never charge twice.
 */
export const AdminGaragePackageCharge = memo(({ garage, onCharged }: AdminGaragePackageChargeProps) => {
  const { showToast } = useToast();
  const [packages, setPackages] = useState<PackageDefLike[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selected, setSelected] = useState<PackageDefLike | null>(null);
  const [isCharging, setIsCharging] = useState(false);

  useEffect(() => {
    let cancelled = false;
    adminBillingService.getPackages()
      .then((list) => { if (!cancelled) setPackages(list); })
      .catch(() => { if (!cancelled) showToast('تعذر تحميل قائمة الباقات', 'error'); })
      .finally(() => { if (!cancelled) setIsLoading(false); });
    return () => { cancelled = true; };
  }, [showToast]);

  const handleConfirm = useCallback(async () => {
    if (!selected || isCharging) return;
    setIsCharging(true);
    try {
      const idempotencyKey = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `adm-${Date.now()}-${Math.random().toString(36).slice(2)}`;
      const result = await adminBillingService.adminActivatePackage(garage.id, selected.id, idempotencyKey) as ActivateResult;
      onCharged({
        packageEndsAt: Number(result.packageEndsAt),
        packageId: selected.id,
        packageName: result.packageName || selected.name,
      });
      showToast('تم تفعيل الباقة', 'success');
    } catch {
      showToast('تعذّر تفعيل الباقة. حاول مرة أخرى.', 'error');
    } finally {
      setIsCharging(false);
      setSelected(null);
    }
  }, [selected, isCharging, garage.id, onCharged, showToast]);

  const endsAt = garage.packageEndsAt != null ? safeDate(garage.packageEndsAt).getTime() : null;
  const isExpired = endsAt != null && Date.now() >= endsAt;
  const daysRemaining = endsAt != null ? Math.max(0, Math.ceil((endsAt - Date.now()) / MS_PER_DAY)) : null;
  const daysClass = endsAt == null
    ? 'text-slate-400'
    : isExpired
      ? 'text-rose-600 dark:text-rose-400'
      : daysRemaining !== null && daysRemaining <= 5
        ? 'text-yellow-600 dark:text-yellow-400'
        : 'text-emerald-600 dark:text-emerald-400';

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 elev-panel">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-[12.5px] font-black text-slate-900 dark:text-white flex items-center gap-2">
          <PackagePlus className="w-4 h-4 text-amber-500" />
          <span>{'شحن باقة للجراج'}</span>
        </h3>
        {endsAt != null ? (
          <span className={`text-[11px] font-black flex items-center gap-1 ${daysClass}`} data-testid="admin-garage-package-status">
            <CalendarClock className="w-3.5 h-3.5" />
            {isExpired
              ? 'منتهية'
              : `${formatNumberEn(daysRemaining ?? 0)} يوم متبقي — حتى ${safeDate(garage.packageEndsAt).toLocaleDateString('ar-EG')}`}
          </span>
        ) : (
          <span className="text-[11px] font-black text-slate-400" data-testid="admin-garage-package-status">{'لا توجد باقة نشطة'}</span>
        )}
      </div>

      {isLoading ? (
        <div className="py-4 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
        </div>
      ) : packages.length === 0 ? (
        <p className="text-center text-xs font-bold text-slate-400 py-3">{'لا توجد باقات في الكتالوج — أضف باقات من صفحة «باقات الجراجات»'}</p>
      ) : (
        <div className="space-y-2">
          {packages.map((pkg) => (
            <button
              key={pkg.id}
              type="button"
              disabled={isCharging}
              onClick={() => setSelected(pkg)}
              className="w-full min-h-11 px-3 rounded-xl border border-slate-200 dark:border-slate-700 flex items-center justify-between gap-3 text-right disabled:opacity-50"
            >
              <span className="font-black text-[13px] text-slate-900 dark:text-white truncate">{pkg.name}</span>
              <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 shrink-0">
                {`${formatNumberEn(pkg.days)} يوم — ${formatNumberEn(pkg.priceEgp)} ج.م`}
              </span>
            </button>
          ))}
        </div>
      )}

      <ConfirmDialog
        isOpen={selected !== null}
        title={`تفعيل باقة ${selected?.name ?? ''}`}
        message={
          garage.name
            ? `سيتم إضافة ${formatNumberEn(selected?.days ?? 0)} يوم على المتبقي لجراج «${garage.name}». السعر: ${formatNumberEn(selected?.priceEgp ?? 0)} ج.م`
            : `سيتم إضافة ${formatNumberEn(selected?.days ?? 0)} يوم على المتبقي. السعر: ${formatNumberEn(selected?.priceEgp ?? 0)} ج.م`
        }
        confirmText="تفعيل الباقة"
        cancelText="إلغاء"
        tone="warning"
        onConfirm={handleConfirm}
        onCancel={() => setSelected(null)}
      />
    </div>
  );
});
