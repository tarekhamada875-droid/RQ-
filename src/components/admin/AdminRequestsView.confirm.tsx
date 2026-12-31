import React from 'react';
import { Garage } from '../../types';
import type { DelegatePackageRequest } from '../../services/delegateService';
import { formatNumberEn } from '../../utils/money';
import { ConfirmDialog } from '../ui/ConfirmDialog';
import { FastInput } from '../ui/FastInput';

export type ConfirmTarget =
  | { kind: 'garage-reject'; garage: Garage }
  | { kind: 'package-approve'; request: DelegatePackageRequest }
  | { kind: 'package-reject'; request: DelegatePackageRequest };

interface AdminRequestsConfirmDialogProps {
  confirmTarget: ConfirmTarget | null;
  rejectReason: string;
  onCancel: () => void;
  onConfirmGarage: (garage: Garage, action: 'approve' | 'reject') => void | Promise<void>;
  onConfirmPackage: (
    request: DelegatePackageRequest,
    action: 'approve' | 'reject',
  ) => void | Promise<void>;
  onRejectReasonChange: (reason: string) => void;
}

export const AdminRequestsConfirmDialog: React.FC<AdminRequestsConfirmDialogProps> = ({
  confirmTarget,
  rejectReason,
  onCancel,
  onConfirmGarage,
  onConfirmPackage,
  onRejectReasonChange,
}) => (
  <>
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
        onConfirm={() => onConfirmGarage(confirmTarget.garage, 'reject')}
        onCancel={onCancel}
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
        onConfirm={() => onConfirmPackage(confirmTarget.request, 'approve')}
        onCancel={onCancel}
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
        onConfirm={() => onConfirmPackage(confirmTarget.request, 'reject')}
        onCancel={onCancel}
      >
        <div className="space-y-1.5 text-right">
          <label htmlFor="package-reject-reason" className="block text-xs font-bold text-slate-500 dark:text-slate-400">
            سبب الرفض (اختياري)
          </label>
          <FastInput
            id="package-reject-reason"
            defaultValue={rejectReason}
            onCommit={onRejectReasonChange}
            onLiveValue={onRejectReasonChange}
            placeholder="مثال: المبلغ غير مطابق للتحويل"
            maxLength={200}
          />
        </div>
      </ConfirmDialog>
    )}
  </>
);
