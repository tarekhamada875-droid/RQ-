/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { memo, useCallback, useEffect, useState } from 'react';
import { ChevronDown, History, Loader2 } from 'lucide-react';
import { Garage } from '../../../types';
import { safeDate } from '../../../utils/dates';
import { formatNumberEn } from '../../../utils/money';
import { adminBillingService, type AdminGarageSale, type PackageDefLike } from '../../../services/adminBillingService';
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

/**
 * Admin walk-in sale, wallet layout (owner pick, design «ب», 2026-12-17):
 * the three shortest packages are one-tap quick buttons; any further catalog
 * packages fold behind "باقات تانية" and list only those extras — never
 * repeating the quick ones (owner redundancy fix, 2026-12-20). The garage's
 * purchase history sits right under the charging so the admin can see what
 * was paid without leaving.
 * Every tap sends a fresh idempotency key — a double-tap can never charge
 * twice.
 */
export const AdminGaragePackageCharge = memo(({ garage, onCharged }: AdminGaragePackageChargeProps) => {
  const { showToast } = useToast();
  const [packages, setPackages] = useState<PackageDefLike[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [selected, setSelected] = useState<PackageDefLike | null>(null);
  const [isCharging, setIsCharging] = useState(false);
  const [showCatalog, setShowCatalog] = useState(false);
  const [sales, setSales] = useState<AdminGarageSale[]>([]);

  useEffect(() => {
    let cancelled = false;
    adminBillingService.getPackages()
      .then((list) => { if (!cancelled) setPackages(list); })
      .catch(() => { if (!cancelled) showToast('تعذر تحميل قائمة الباقات', 'error'); })
      .finally(() => { if (!cancelled) setIsLoading(false); });
    return () => { cancelled = true; };
  }, [showToast]);

  const loadSales = useCallback(async () => {
    try {
      const rows = await adminBillingService.getGarageSales(garage.id, 5);
      setSales(rows);
    } catch {
      setSales([]);
    }
  }, [garage.id]);

  useEffect(() => {
    void loadSales();
  }, [loadSales]);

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
      void loadSales();
    } catch {
      showToast('تعذّر تفعيل الباقة. حاول مرة أخرى.', 'error');
    } finally {
      setIsCharging(false);
      setSelected(null);
    }
  }, [selected, isCharging, garage.id, onCharged, showToast, loadSales]);

  const byDaysAsc = [...packages].sort((a, b) => a.days - b.days);
  const quickPackages = byDaysAsc.slice(0, 3);
  const extraPackages = byDaysAsc.slice(3);

  return (
    <div className="bg-white dark:bg-slate-900 rounded-2xl border border-slate-200 dark:border-slate-800 p-4 space-y-3 elev-panel">
      <h3 className="text-[12.5px] font-black text-slate-900 dark:text-white">
        <span>{'شحن سريع'}</span>
      </h3>

      {isLoading ? (
        <div className="py-4 flex justify-center">
          <Loader2 className="w-5 h-5 animate-spin text-slate-400" />
        </div>
      ) : packages.length === 0 ? (
        <p className="text-center text-xs font-bold text-slate-400 py-3">{'لا توجد باقات في الكتالوج — أضف باقات من صفحة «باقات الجراجات»'}</p>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-2">
            {quickPackages.map((pkg) => (
              <button
                key={pkg.id}
                type="button"
                disabled={isCharging}
                onClick={() => setSelected(pkg)}
                className={`min-h-[62px] rounded-xl border-2 px-2 py-2 text-center disabled:opacity-50 cursor-pointer ${
                  selected?.id === pkg.id
                    ? 'border-slate-900 bg-slate-50 dark:border-slate-100 dark:bg-slate-800'
                    : 'border-slate-200 dark:border-slate-700'
                }`}
              >
                <div className="text-[12px] font-black text-slate-900 dark:text-white truncate">{pkg.name}</div>
                <div className="text-[10.5px] font-bold text-slate-500 dark:text-slate-400">{formatNumberEn(pkg.priceEgp)} ج.م</div>
              </button>
            ))}
          </div>

          {selected && (
            <button
              type="button"
              disabled={isCharging}
              onClick={handleConfirm}
              className="w-full min-h-11 rounded-xl bg-slate-900 dark:bg-white text-white dark:text-slate-900 text-xs font-black disabled:opacity-60 cursor-pointer"
            >
              {isCharging ? 'جاري الشحن...' : `تأكيد شحن «${selected.name}» — ${formatNumberEn(selected.priceEgp)} ج.م`}
            </button>
          )}

          {extraPackages.length > 0 && (
            <button
              type="button"
              onClick={() => setShowCatalog(!showCatalog)}
              className="w-full text-[11px] font-black text-slate-500 dark:text-slate-400 cursor-pointer flex items-center justify-center gap-1"
            >
              <span>{'باقات تانية من الكتالوج'}</span>
              <ChevronDown className={`w-3.5 h-3.5 transition-transform ${showCatalog ? 'rotate-180' : ''}`} />
            </button>
          )}

          {showCatalog && extraPackages.length > 0 && (
            <div className="space-y-2">
              {extraPackages.map((pkg) => (
                <button
                  key={pkg.id}
                  type="button"
                  disabled={isCharging}
                  onClick={() => setSelected(pkg)}
                  className={`w-full min-h-11 px-3 rounded-xl border flex items-center justify-between gap-3 text-right disabled:opacity-50 cursor-pointer ${
                    selected?.id === pkg.id
                      ? 'border-slate-900 bg-slate-50 dark:border-slate-100 dark:bg-slate-800'
                      : 'border-slate-200 dark:border-slate-700'
                  }`}
                >
                  <span className="font-black text-[13px] text-slate-900 dark:text-white truncate">{pkg.name}</span>
                  <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400 shrink-0">
                    {`${formatNumberEn(pkg.days)} يوم — ${formatNumberEn(pkg.priceEgp)} ج.م`}
                  </span>
                </button>
              ))}
            </div>
          )}
        </>
      )}

      <div className="border-t border-slate-100 dark:border-slate-800 pt-3">
        <div className="flex items-center gap-1.5 text-[11px] font-black text-slate-500 dark:text-slate-400 mb-1">
          <History className="w-3.5 h-3.5" />
          <span>{'آخر الشراء'}</span>
        </div>
        {sales.length === 0 ? (
          <p className="text-[11px] font-bold text-slate-400 py-1">{'لا توجد عمليات شراء بعد'}</p>
        ) : (
          sales.map((sale) => (
            <div key={sale.id} className="flex items-center justify-between gap-2 py-1.5 border-b border-dashed border-slate-100 dark:border-slate-800 last:border-none">
              <span className="text-[11.5px] font-black text-slate-700 dark:text-slate-300 truncate">{sale.packageName}</span>
              <span className="text-[10.5px] font-bold text-slate-400 shrink-0">
                {safeDate(sale.createdAt).toLocaleDateString('ar-EG')} — {formatNumberEn(sale.priceEgp)} ج.م
              </span>
            </div>
          ))
        )}
      </div>
    </div>
  );
});
