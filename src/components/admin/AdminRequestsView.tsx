import React, { useState, useCallback, useMemo } from 'react';
import { Check, X, Building2, ClipboardList, Loader2, Package } from 'lucide-react';
import { Garage } from '../../types';
import { safeDate } from '../../utils/dates';
import { adminBillingService } from '../../services/adminBillingService';
import type { DelegatePackageRequest } from '../../services/delegateService';
import { formatNumberEn } from '../../utils/money';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { FastInput } from '../ui/FastInput';

interface AdminRequestsViewProps {
  /** Server-authoritative pending garages (Worker /api/admin/pending-queues). */
  pendingGarages: Garage[];
  /** Server-authoritative pending package requests (same endpoint). */
  packageRequests: DelegatePackageRequest[];
  queuesLoading: boolean;
  /** Fail-loud (owner audit finding #2): a failed fetch must never read as
      "nothing pending" — the view shows an explicit error + retry. */
  queuesError: boolean;
  /** True when a queue exceeded its server cap — the view says so instead of
      silently showing a truncated list as if it were the whole queue. */
  queuesTruncated: boolean;
  onRetryQueues: () => void;
  handleApproveGarage: (garage: Garage) => Promise<void>;
  handleRejectGarage: (garage: Garage) => Promise<void>;
}

/**
 * One merged, newest-first queue of everything waiting on the admin:
 * garage registration requests + delegate package requests.
 *
 * Previously each section had its own header card + its own empty state,
 * so an all-clear page repeated "nothing pending" four times. Now one slim
 * header carries both live counters inline, and a single queue/empty state
 * follows. Card identities stay distinct (icon, tag text, and the approve
 * button's promise: تفعيل الجراج vs تفعيل الباقة) — Signal keeps color for
 * urgency only, not for category decoration.
 */

type QueueItem =
  | { kind: 'garage'; key: string; timestamp: number; garage: Garage }
  | { kind: "package"; key: string; timestamp: number; request: DelegatePackageRequest };

const garageTimestamp = (g: Garage): number => {
  if (!g?.createdAt) return 0;
  const d = safeDate(g.createdAt);
  return isNaN(d.getTime()) ? 0 : d.getTime();
};

export const AdminRequestsView: React.FC<AdminRequestsViewProps> = ({
  pendingGarages,
  packageRequests,
  queuesLoading,
  queuesError,
  queuesTruncated,
  onRetryQueues,
  handleApproveGarage,
  handleRejectGarage,
}) => {
  const [processingGarageId, setProcessingGarageId] = useState<string | null>(null);
  const [processingGarageAction, setProcessingGarageAction] = useState<'approve' | 'reject' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Package request action state — the LIST itself is owned by the
  // useAdminPendingQueues hook (server-authoritative, fail-loud) and arrives
  // via props; this view only tracks in-flight actions + action errors.
  const [processingPackageRequestId, setProcessingPackageRequestId] = useState<string | null>(null);
  const [processingPackageRequestAction, setProcessingPackageRequestAction] = useState<'approve' | 'reject' | null>(null);
  const [packageRequestError, setPackageRequestError] = useState<string | null>(null);

  // One-tap irreversible actions get the shared confirm dialog first (audit
  // 2026-12-14): rejecting a garage discards the delegate's work, approving
  // package adds time, rejecting package discards the request (with an
  // optional reason the delegate will read). Approval of a garage stays
  // one-tap — it is the queue's primary action and fully reversible later
  // via the garage's service lock.
  type ConfirmTarget =
    | { kind: 'garage-reject'; garage: Garage }
    | { kind: 'package-approve'; request: DelegatePackageRequest }
    | { kind: 'package-reject'; request: DelegatePackageRequest };
  const [confirmTarget, setConfirmTarget] = useState<ConfirmTarget | null>(null);
  const [rejectReason, setRejectReason] = useState('');

  // Post-action re-sync: approval/rejection must reflect immediately in the
  // server-authoritative queue (badge + view share the same source).
  const handleRetryQueues = useCallback(() => {
    onRetryQueues();
  }, [onRetryQueues]);

  // The unified queue: both kinds merged, newest first. A missing timestamp
  // sorts last (0) instead of crashing the sort.
  const queue = useMemo<QueueItem[]>(() => {
    const items: QueueItem[] = [
      ...(Array.isArray(pendingGarages) ? pendingGarages : []).map((garage) => ({
        kind: 'garage' as const,
        key: `garage-${garage.id}`,
        timestamp: garageTimestamp(garage),
        garage,
      })),
      ...packageRequests.map((request) => ({
        kind: "package" as const,
        key: `package-${request.id}`,
        timestamp: request.createdAt || 0,
        request,
      })),
    ];
    return items.sort((a, b) => b.timestamp - a.timestamp);
  }, [pendingGarages, packageRequests]);

  const processGarage = async (garage: Garage, action: 'approve' | 'reject') => {
    if (processingGarageId) return;
    setProcessingGarageId(garage.id);
    setProcessingGarageAction(action);
    setActionError(null);
    try {
      if (action === 'approve') await handleApproveGarage(garage);
      else await handleRejectGarage(garage);
    } catch (error) {
      console.error(`Failed to ${action} garage application:`, error);
      setActionError(action === 'approve'
        ? 'تعذر تفعيل الجراج. يرجى المحاولة مرة أخرى.'
        : 'تعذر رفض طلب الجراج. يرجى المحاولة مرة أخرى.');
    } finally {
      setProcessingGarageId(null);
      setProcessingGarageAction(null);
    }
  };

  const processPackageRequest = async (
    request: DelegatePackageRequest,
    action: 'approve' | 'reject',
    rejectionReason?: string,
  ) => {
    if (processingPackageRequestId) return;
    setProcessingPackageRequestId(request.id);
    setProcessingPackageRequestAction(action);
    setPackageRequestError(null);
    try {
      if (action === 'approve') {
        await adminBillingService.approvePackageRequest(request.id, `apr_${request.id}`);
      } else {
        await adminBillingService.rejectPackageRequest(request.id, rejectionReason);
      }
      handleRetryQueues();
    } catch (error) {
      console.error(`Failed to ${action} package request:`, error);
      setPackageRequestError(action === 'approve'
        ? 'تعذر الموافقة على طلب الباقة. يرجى المحاولة مرة أخرى.'
        : 'تعذر رفض طلب الباقة. يرجى المحاولة مرة أخرى.');
    } finally {
      setProcessingPackageRequestId(null);
      setProcessingPackageRequestAction(null);
    }
  };

  const openConfirm = (target: ConfirmTarget) => {
    setRejectReason('');
    setConfirmTarget(target);
  };

  const runConfirmedGarage = async (garage: Garage, action: 'approve' | 'reject') => {
    setConfirmTarget(null);
    await processGarage(garage, action);
  };

  const runConfirmedPackage = async (request: DelegatePackageRequest, action: 'approve' | 'reject') => {
    const reason = action === 'reject' ? rejectReason.trim() : undefined;
    setConfirmTarget(null);
    setRejectReason('');
    await processPackageRequest(request, action, reason);
  };

  return (
    <div className="max-w-4xl mx-auto space-y-4 dir-rtl text-right font-sans arrive-group" dir="rtl">
      {/* One slim header for the whole queue — both counters inline next to
          the title instead of two full-width cards with floating badges. */}
      <div className="rounded-2xl border border-slate-200 bg-white p-3.5 dark:border-slate-800 dark:bg-slate-900">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            <ClipboardList className="h-5 w-5" />
          </div>
          <h2 className="text-base font-black text-slate-900 dark:text-white">طلبات معلقة</h2>
        </div>
        <div className="mt-3 flex flex-row items-center gap-2">
          <span className="flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-black text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            <span>طلبات تسجيل الجراجات</span>
            <span className="font-mono">{pendingGarages.length}</span>
          </span>
          <span className="flex items-center gap-1.5 rounded-lg bg-slate-100 px-2.5 py-1 text-[11px] font-black text-slate-600 dark:bg-slate-800 dark:text-slate-300">
            <span>طلبات الباقات</span>
            <span className="font-mono">{packageRequests.length}</span>
          </span>
        </div>
      </div>

      {queuesError && (
        <div role="alert" className="space-y-2 rounded-xl border border-red-200 bg-red-50 px-4 py-3 dark:border-red-900/40 dark:bg-red-950/30">
          <p className="text-sm font-bold text-red-700 dark:text-red-300">
            {'تعذّر تحميل الطلبات المعلقة. القائمة المعروضة قد تكون قديمة — إعادة المحاولة مطلوبة.'}
          </p>
          <button
            type="button"
            onClick={onRetryQueues}
            className="cursor-pointer rounded-lg bg-red-600 px-4 py-2 text-xs font-black text-white"
          >
            {'إعادة المحاولة'}
          </button>
        </div>
      )}
      {queuesTruncated && !queuesError && (
        <div role="status" className="rounded-xl border border-yellow-300 bg-yellow-50 px-4 py-3 text-xs font-black text-yellow-800 dark:border-yellow-900/40 dark:bg-yellow-950/30 dark:text-yellow-300">
          {'هناك طلبات أكثر مما يمكن عرضه دفعة واحدة — المعالجة تخفض العدد والباقي يظهر تلقائيًا.'}
        </div>
      )}

      {actionError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-red-700 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300">
          {actionError}
        </div>
      )}
      {packageRequestError && (
        <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm font-bold text-red-700 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-300">
          {packageRequestError}
        </div>
      )}

      {queuesLoading && queue.length === 0 ? (
        <div className="flex items-center justify-center rounded-2xl border border-slate-200 bg-white py-12 dark:border-slate-800 dark:bg-slate-900">
          <Loader2 className="h-6 w-6 animate-spin text-slate-400" />
        </div>
      ) : queue.length === 0 ? (
        <div className="space-y-2 rounded-2xl border border-slate-200 bg-white py-10 text-center dark:border-slate-800 dark:bg-slate-900">
          <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100 text-slate-400 dark:bg-slate-800">
            <ClipboardList className="h-6 w-6" />
          </div>
          <h3 className="text-sm font-black text-slate-800 dark:text-slate-200">لا توجد طلبات معلقة</h3>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4">
          {queue.map((item) =>
            item.kind === 'garage' ? (() => {
              const garage = item.garage;
              const isProcessing = processingGarageId === garage.id;
              const isApproving = isProcessing && processingGarageAction === 'approve';
              const isRejecting = isProcessing && processingGarageAction === 'reject';
              return (
                <div
                  key={item.key}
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
                      onClick={() => void processGarage(garage, 'approve')}
                      disabled={isProcessing}
                      className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-900 py-3 text-xs font-black text-white disabled:opacity-50 sm:text-sm dark:bg-white dark:text-slate-900"
                    >
                      {isApproving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4 stroke-[3]" />}
                      <span>{isApproving ? 'جاري التفعيل...' : 'تأكيد وتفعيل الجراج'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openConfirm({ kind: 'garage-reject', garage })}
                      disabled={isProcessing}
                      className="flex cursor-pointer items-center justify-center gap-1.5 rounded-2xl border border-red-200 bg-red-50 px-5 py-3 text-xs font-black text-red-600 disabled:opacity-50 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-400 sm:text-sm"
                    >
                      {isRejecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4 stroke-[3]" />}
                      <span>{isRejecting ? 'جاري الرفض...' : 'رفض'}</span>
                    </button>
                  </div>
                </div>
              );
            })() : (() => {
              const request = item.request;
              const isProcessing = processingPackageRequestId === request.id;
              const isApproving = isProcessing && processingPackageRequestAction === 'approve';
              const isRejecting = isProcessing && processingPackageRequestAction === 'reject';
              return (
                <div
                  key={item.key}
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
                          <span>المندوب:</span>
                          <span className="font-black text-slate-900 dark:text-white">{request.delegateName || request.delegateId}</span>
                        </p>
                      </div>
                    </div>
                    <span className="shrink-0 rounded-lg border border-slate-200 bg-slate-100 px-2.5 py-1 text-[11px] font-black text-slate-600 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300">
                      {request.packageName || 'باقة'}
                    </span>
                  </div>

                  {/* Show the deal BEFORE the click — approval extends the
                      garage's expiry. */}
                  <div className="rounded-xl bg-slate-50 px-3 py-2 text-center text-[11px] font-black text-slate-700 dark:bg-slate-800/50 dark:text-slate-200">
                    الموافقة ستضيف{' '}
                    <span className="font-mono">{formatNumberEn(request.days)}</span> يوم{' '}
                    لجراج «{request.garageName || request.garageId}» مقابل{' '}
                    <span className="font-mono">{formatNumberEn(request.priceEgp)}</span> ج.م
                  </div>

                  <div className="flex items-center gap-3 pt-2">
                    <button
                      type="button"
                      onClick={() => openConfirm({ kind: 'package-approve', request })}
                      disabled={isProcessing}
                      className="flex flex-1 cursor-pointer items-center justify-center gap-2 rounded-xl bg-slate-900 py-3 text-xs font-black text-white disabled:opacity-50 sm:text-sm dark:bg-white dark:text-slate-900"
                    >
                      {isApproving ? <Loader2 className="h-4 w-4 animate-spin" /> : <Check className="h-4 w-4 stroke-[3]" />}
                      <span>{isApproving ? 'جاري الموافقة...' : 'موافقة وتفعيل الباقة'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => openConfirm({ kind: 'package-reject', request })}
                      disabled={isProcessing}
                      className="flex cursor-pointer items-center justify-center gap-1.5 rounded-2xl border border-red-200 bg-red-50 px-5 py-3 text-xs font-black text-red-600 disabled:opacity-50 dark:border-red-900/40 dark:bg-red-950/30 dark:text-red-400 sm:text-sm"
                    >
                      {isRejecting ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4 stroke-[3]" />}
                      <span>{isRejecting ? 'جاري الرفض...' : 'رفض'}</span>
                    </button>
                  </div>
                </div>
              );
            })()
          )}
        </div>
      )}

      {confirmTarget?.kind === 'garage-reject' && (
        <ConfirmDialog
          isOpen
          tone="danger"
          title="رفض طلب الجراج"
          message={(
            <>
              سيتم رفض طلب تسجيل «{confirmTarget.garage.name}»
              {confirmTarget.garage.ownerName ? ` (${confirmTarget.garage.ownerName})` : ''} نهائيًا.
              سيتمكن صاحبه من التقديم مرة أخرى فقط.
            </>
          )}
          confirmText="تأكيد الرفض"
          onConfirm={() => runConfirmedGarage(confirmTarget.garage, 'reject')}
          onCancel={() => setConfirmTarget(null)}
        />
      )}

      {confirmTarget?.kind === 'package-approve' && (
        <ConfirmDialog
          isOpen
          tone="warning"
          title="تفعيل الباقة"
          message={(
            <>
              سيتم تفعيل «{confirmTarget.request.packageName}» لجراج
              {' '}«{confirmTarget.request.garageName || confirmTarget.request.garageId}»:
              {' '}<span className="font-mono">{formatNumberEn(confirmTarget.request.days)}</span> يوم
              مقابل <span className="font-mono">{formatNumberEn(confirmTarget.request.priceEgp)}</span> ج.م.
            </>
          )}
          confirmText="موافقة وتفعيل الباقة"
          onConfirm={() => runConfirmedPackage(confirmTarget.request, 'approve')}
          onCancel={() => setConfirmTarget(null)}
        />
      )}

      {confirmTarget?.kind === 'package-reject' && (
        <ConfirmDialog
          isOpen
          tone="danger"
          title="رفض طلب الباقة"
          message={(
            <>
              سيتم رفض طلب «{confirmTarget.request.packageName}» لجراج
              {' '}«{confirmTarget.request.garageName || confirmTarget.request.garageId}».
            </>
          )}
          confirmText="تأكيد الرفض"
          onConfirm={() => runConfirmedPackage(confirmTarget.request, 'reject')}
          onCancel={() => setConfirmTarget(null)}
        >
          <div className="space-y-1.5 text-right">
            <label htmlFor="package-reject-reason" className="block text-xs font-bold text-slate-500 dark:text-slate-400">
              سبب الرفض (اختياري)
            </label>
            <FastInput
              id="package-reject-reason"
              defaultValue={rejectReason}
              onCommit={setRejectReason}
              onLiveValue={setRejectReason}
              placeholder="مثال: المبلغ غير مطابق للتحويل"
              maxLength={200}
            />
          </div>
        </ConfirmDialog>
      )}
    </div>
  );
};
