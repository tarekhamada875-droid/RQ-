import React from 'react';
import { Check, X, Building2, Loader2, Package, Phone } from 'lucide-react';
import { Garage, GaragePaymentRequest } from '../../types';
import { formatNumberEn } from '../../utils/money';

interface GarageRequestCardProps {
  garage: Garage;
  isProcessing: boolean;
  isApproving: boolean;
  isRejecting: boolean;
  onApprove: () => void;
  onReject: () => void;
}

export const GarageRequestCard: React.FC<GarageRequestCardProps> = ({
  garage,
  isProcessing,
  isApproving,
  isRejecting,
  onApprove,
  onReject,
}) => (
  <div
    className="space-y-3.5 rounded-xl border border-slate-200 bg-white p-4 elev-tile dark:border-slate-800 dark:bg-slate-900 sm:p-5"
  >
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
          <Building2 className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <h3 className="truncate text-base font-black leading-tight text-slate-900 dark:text-white sm:text-lg">{garage.name}</h3>
          <p className="mt-0.5 flex items-center gap-1 text-xs font-bold text-slate-400">
            <span>المندوب:</span>
            <span className="font-black text-slate-900 dark:text-white">{garage.createdByDelegateName || 'غير محدد'}</span>
          </p>
        </div>
      </div>
      <span className="shrink-0 rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1 text-[11px] font-black text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
        جراج جديد
      </span>
    </div>

    <div className="grid grid-cols-2 gap-3 rounded-2xl border border-slate-200 bg-slate-50 p-3 text-xs font-bold dark:border-slate-800 dark:bg-slate-800/50">
      <div>
        <span className="block text-[11px] text-slate-400">رقم الهاتف</span>
        <span className="font-mono text-slate-900 dark:text-white">{garage.phone || 'بدون هاتف'}</span>
      </div>
      <div>
        <span className="block text-[11px] text-slate-400">سعر الساعة / المبيت</span>
        <span className="font-mono text-slate-900 dark:text-white">{garage.hourlyRate} / {garage.overnightRate} ج.م</span>
      </div>
    </div>

    <div className="flex items-center gap-3 pt-2">
      <button
        type="button"
        onClick={onApprove}
        disabled={isProcessing}
        className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-900 py-3 text-xs font-black text-white disabled:opacity-50 sm:text-sm dark:bg-white dark:text-slate-900"
      >
        {isApproving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4 stroke-[3]" />}
        <span>{isApproving ? 'جاري التفعيل...' : 'تأكيد وتفعيل الجراج'}</span>
      </button>
      <button
        type="button"
        onClick={onReject}
        disabled={isProcessing}
        className="flex cursor-pointer items-center justify-center gap-1.5 rounded-2xl border border-red-200 bg-red-50 px-5 py-3 text-xs font-black text-red-600 disabled:opacity-50 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-400 sm:text-sm"
      >
        {isRejecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4 stroke-[3]" />}
        <span>{isRejecting ? 'جاري الرفض...' : 'رفض'}</span>
      </button>
    </div>
  </div>
);

interface GaragePaymentRequestCardProps {
  request: GaragePaymentRequest;
  isProcessing: boolean;
  isApproving: boolean;
  isRejecting: boolean;
  onApprove: () => void;
  onReject: () => void;
}

/**
 * One garage renewal payment request (owner decision 2027-01). Shows the
 * garage name, package, price, and the sender phone the owner says they
 * transferred from — there is no delegate on a garage request.
 */
export const GaragePaymentRequestCard: React.FC<GaragePaymentRequestCardProps> = ({
  request,
  isProcessing,
  isApproving,
  isRejecting,
  onApprove,
  onReject,
}) => (
  <div
    className="space-y-3.5 rounded-xl border border-slate-200 bg-white p-4 elev-tile dark:border-slate-800 dark:bg-slate-900 sm:p-5"
  >
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-slate-200 bg-slate-100 text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
          <Package className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <h3 className="truncate text-base font-black leading-tight text-slate-900 dark:text-white sm:text-lg">
            {request.garageName || request.garageId}
          </h3>
          <p className="mt-0.5 flex items-center gap-1 text-xs font-bold text-slate-400">
            <Phone className="h-3 w-3 shrink-0" aria-hidden="true" />
            <span className="font-mono font-black text-slate-900 dark:text-white" dir="ltr">{request.senderPhone || '—'}</span>
          </p>
        </div>
      </div>
      <span className="shrink-0 rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1 text-[11px] font-black text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
        {request.packageName || 'باقة'}
      </span>
    </div>

    {/* Show the deal BEFORE the click — approval extends the
        garage's expiry. The request alone does not prove payment;
        the admin verifies the actual transfer first. */}
    <div className="rounded-xl bg-slate-50 px-3 py-2 text-center text-[11px] font-black text-slate-700 dark:bg-slate-800/50 dark:text-slate-200">
      الموافقة ستضيف{' '}
      <span className="font-mono">{formatNumberEn(request.days)}</span> يوم{' '}
      لجراج «{request.garageName || request.garageId}» مقابل{' '}
      <span className="font-mono">{formatNumberEn(request.priceEgp)}</span> ج.م
    </div>

    <div className="flex items-center gap-3 pt-2">
      <button
        type="button"
        onClick={onApprove}
        disabled={isProcessing}
        className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-900 py-3 text-xs font-black text-white disabled:opacity-50 sm:text-sm dark:bg-white dark:text-slate-900"
      >
        {isApproving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4 stroke-[3]" />}
        <span>{isApproving ? 'جاري الموافقة...' : 'موافقة وتفعيل الباقة'}</span>
      </button>
      <button
        type="button"
        onClick={onReject}
        disabled={isProcessing}
        className="flex cursor-pointer items-center justify-center gap-1.5 rounded-2xl border border-red-200 bg-red-50 px-5 py-3 text-xs font-black text-red-600 disabled:opacity-50 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-400 sm:text-sm"
      >
        {isRejecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4 stroke-[3]" />}
        <span>{isRejecting ? 'جاري الرفض...' : 'رفض'}</span>
      </button>
    </div>
  </div>
);
