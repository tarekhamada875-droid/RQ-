import React from 'react';
import { Loader2, Package, X } from 'lucide-react';
import { Garage } from '../../types';
import { formatNumberEn } from '../../utils/money';
import { ModalShell } from '../ui/ModalShell';

interface PackageRequestModalProps {
  garage: Garage;
  availablePackages: Array<{ id: string; name: string; days: number; priceEgp: number }>;
  selectedPackageId: string;
  error: string | null;
  submitting: boolean;
  onSelectPackage: (id: string) => void;
  onClose: () => void;
  onSubmit: (e: React.FormEvent) => void;
}

export const PackageRequestModal = ({
  garage,
  availablePackages,
  selectedPackageId,
  error,
  submitting,
  onSelectPackage,
  onClose,
  onSubmit,
}: PackageRequestModalProps) => (
  <ModalShell
    onClose={onClose}
    zIndex="z-50"
    overlayClassName="overflow-y-auto"
    panelClassName="bg-white dark:bg-slate-900 w-full max-w-md rounded-2xl p-6 sm:p-8 relative my-auto border border-slate-200 dark:border-slate-800"
  >
    <div className="flex justify-between items-center mb-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-[#16A34A]/15 border border-[#16A34A]/30 text-[#16A34A] dark:text-[#4ADE80] rounded-xl flex items-center justify-center">
          <Package className="w-5 h-5" />
        </div>
        <div>
          <h2 className="text-lg font-black text-slate-900 dark:text-white">طلب باقة</h2>
          <p className="text-xs font-bold text-slate-400">{garage.name}</p>
        </div>
      </div>
      <button
        type="button"
        onClick={onClose}
        className="w-9 h-9 bg-red-500/10 text-red-500 rounded-xl flex shrink-0 items-center justify-center outline-none cursor-pointer"
      >
        <X className="w-5 h-5" />
      </button>
    </div>

    <p className="mb-4 rounded-xl border border-[#BBF7D0] bg-[#F0FDF4] px-4 py-3 text-right text-xs font-bold leading-relaxed text-[#14532D] dark:border-[#0B3D20]/50 dark:bg-[#052E16]/30 dark:text-[#86EFAC]">
      اختر الباقة اللي الجراج دفع فيها. الطلب بيروح للإدارة للمراجعة، والباقة تنفّع بعد الموافقة.
    </p>

    <form onSubmit={onSubmit} className="space-y-4 text-right">
      <div className="space-y-1.5">
        <label className="text-xs font-bold text-slate-500 dark:text-slate-400 mr-1">الباقة</label>
        {availablePackages.length === 0 ? (
          <p className="text-xs font-bold text-slate-400 px-3 py-3 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
            لا توجد باقات متاحة حالياً — كلّم الإدارة
          </p>
        ) : (
          <div className="space-y-2">
            {availablePackages.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => onSelectPackage(p.id)}
                className={`w-full flex items-center justify-between px-4 py-3 rounded-xl border text-right ${
                  selectedPackageId === p.id
                    ? 'border-[#16A34A] bg-[#F0FDF4] dark:bg-[#052E16]/30'
                    : 'border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950'
                }`}
              >
                <span className="font-black text-sm text-slate-900 dark:text-white">{p.name}</span>
                <span className="font-mono text-xs font-bold text-slate-500 dark:text-slate-400">
                  {`${formatNumberEn(p.days)} يوم — ${formatNumberEn(p.priceEgp)} ج.م`}
                </span>
              </button>
            ))}
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs font-black text-rose-600 dark:text-rose-400">
            {error}
          </p>
        )}
      </div>

      <button
        type="submit"
        disabled={submitting || availablePackages.length === 0}
        className="w-full bg-slate-900 dark:bg-[#16A34A] text-[#4ADE80] dark:text-slate-950 rounded-xl py-3.5 font-black text-base disabled:opacity-50 mt-2 flex items-center justify-center gap-2"
      >
        {submitting ? <Loader2 className="w-5 h-5 animate-spin" /> : (
          <>
            <Package className="w-4 h-4" />
            <span>إرسال الطلب</span>
          </>
        )}
      </button>
    </form>
  </ModalShell>
);
