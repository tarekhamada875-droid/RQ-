import { Building2, Clock, Package, XCircle } from 'lucide-react';
import { Garage } from '../../types';
import type { DelegatePackageRequest } from '../../services/delegateService';

interface DelegateGarageCardProps {
  garage: Garage;
  latestRequest?: DelegatePackageRequest;
  onRequestPackage: (garage: Garage) => void;
}

export const DelegateGarageCard = ({ garage: g, latestRequest, onRequestPackage }: DelegateGarageCardProps) => {
  const isPendingCreation = g.status === 'pending';
  const hasPendingPackageRequest = latestRequest?.status === 'pending';
  const hasRejectedPackageRequest = latestRequest?.status === 'rejected';

  return (
    <div
      className={`bg-white dark:bg-slate-900 border rounded-2xl p-4 flex flex-col gap-3 elev-tile ${
        isPendingCreation
          ? 'border-dashed border-slate-300 dark:border-slate-800 opacity-75'
          : 'border-slate-200 dark:border-slate-800'
      }`}
    >
      <div className="flex items-center justify-between gap-3">
        <h3 className="font-black text-slate-900 dark:text-white text-base leading-snug">
          {g.name}
        </h3>
        <div className="w-8 h-8 rounded-xl bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400 flex items-center justify-center shrink-0">
          <Building2 className="w-4 h-4" />
        </div>
      </div>

      {isPendingCreation ? (
        <span className="self-start text-[11px] font-bold px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-500 dark:text-slate-400">
          قيد مراجعة الإنشاء
        </span>
      ) : (
        <>
          <span className="self-start text-[11px] font-bold px-2.5 py-1 rounded-lg bg-amber-500/15 text-amber-600 dark:text-amber-400">
            نشط
          </span>

          {hasPendingPackageRequest && (
            <div className="flex items-center gap-1.5 text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-yellow-100 dark:bg-yellow-950/40 text-yellow-700 dark:text-yellow-400">
              <Clock className="w-3 h-3" />
              طلب باقة قيد المراجعة ({latestRequest?.packageName})
            </div>
          )}
          {hasRejectedPackageRequest && (
            <div className="flex flex-col gap-1 text-[11px] font-bold px-2.5 py-1.5 rounded-lg bg-rose-100 dark:bg-rose-950/40 text-rose-700 dark:text-rose-400">
              <span className="flex items-center gap-1.5">
                <XCircle className="w-3 h-3 shrink-0" />
                تم رفض طلب الباقة ({latestRequest?.packageName})
              </span>
              {latestRequest?.rejectionReason && (
                <span className="font-bold">السبب: {latestRequest.rejectionReason}</span>
              )}
            </div>
          )}

          {!hasPendingPackageRequest && (
            <button
              type="button"
              onClick={() => onRequestPackage(g)}
              className="self-start inline-flex items-center gap-1.5 text-xs font-black px-3 py-2 rounded-xl bg-slate-900 dark:bg-amber-500 text-amber-400 dark:text-slate-950 cursor-pointer"
            >
              <Package className="w-3.5 h-3.5" />
              طلب باقة
            </button>
          )}
        </>
      )}
    </div>
  );
};
