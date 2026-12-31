import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminRequestsView } from './AdminRequestsView';
import type { Garage } from '../../types';
import { adminBillingService } from '../../services/adminBillingService';

vi.mock('../../services/adminBillingService', () => ({
  adminBillingService: {
    getPendingQueues: vi.fn().mockResolvedValue({
      pendingGarages: [],
      garagesHasMore: false,
      packageRequests: [],
      packageRequestsHasMore: false,
    }),
    approvePackageRequest: vi.fn().mockResolvedValue(undefined),
    rejectPackageRequest: vi.fn().mockResolvedValue(undefined),
  },
}));

const pendingGarage: Garage = {
  id: 'garage-1',
  name: 'جراج الاختبار',
  phone: '01000000000',
  hourlyRate: 20,
  overnightRate: 100,
  createdAt: new Date('2026-10-23T08:00:00Z'),
  createdByDelegateName: 'مندوب الاختبار',
  status: 'pending',
};


const baseQueueProps = {
  packageRequests: [] as any[],
  queuesLoading: false,
  queuesError: false,
  queuesTruncated: false,
  onRetryQueues: vi.fn(),
};

describe('AdminRequestsView Arabic-only interface', () => {
  it('shows an Arabic error when approving a garage request fails', async () => {
    const handleApproveGarage = vi.fn().mockRejectedValue(new Error('INTERNAL_SERVER_ERROR'));

    render(
      <AdminRequestsView
        pendingGarages={[pendingGarage]}
        {...baseQueueProps}
        handleApproveGarage={handleApproveGarage}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    screen.getByRole('button', { name: 'تأكيد وتفعيل الجراج' }).click();

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'تعذر تفعيل الجراج. يرجى المحاولة مرة أخرى.',
    );
    expect(screen.queryByText('INTERNAL_SERVER_ERROR')).not.toBeInTheDocument();
  });

  it('keeps Arabic copy and RTL layout when a legacy English preference exists', () => {

    render(
      <AdminRequestsView
        pendingGarages={[pendingGarage]}
        {...baseQueueProps}
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByText('طلبات تسجيل الجراجات')).toBeInTheDocument();
    expect(screen.getByText('تأكيد وتفعيل الجراج')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'رفض' })).toBeInTheDocument();
    expect(screen.getByText('طلبات تسجيل الجراجات').closest('[dir]')).toHaveAttribute('dir', 'rtl');
    expect(screen.queryByText('Garage registration requests')).not.toBeInTheDocument();
  });
});

describe('AdminRequestsView unified queue', () => {
  it('merges garage and credit requests into one queue, newest first', async () => {
    const { container } = render(
      <AdminRequestsView
        pendingGarages={[pendingGarage]}
        {...baseQueueProps}
        packageRequests={[
          {
            id: 'pkg-1',
            garageId: 'g2',
            garageName: 'جراج الرصيد',
            delegateId: 'd1',
            delegateName: 'مندوب الرصيد',
            packageId: 'pkg_month',
            packageName: 'شهر كامل',
            days: 30,
            priceEgp: 450,
            status: 'pending',
            // Newer than the garage request (2026-10-23T08:00:00Z)
            createdAt: new Date('2026-10-24T08:00:00Z').getTime(),
            reviewedAt: null,
          },
        ] as any}
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    // Both cards render with their own approve promise.
    expect(await screen.findByText('موافقة وتفعيل الباقة')).toBeInTheDocument();
    expect(screen.getByText('تأكيد وتفعيل الجراج')).toBeInTheDocument();

    // Newest (credit request) appears before the older garage request.
    const creditCard = screen.getByText('جراج الرصيد').closest('h3')!.parentElement!;
    const garageCard = screen.getByText('جراج الاختبار').closest('h3')!.parentElement!;
    expect(
      garageCard.compareDocumentPosition(creditCard) & Node.DOCUMENT_POSITION_PRECEDING,
    ).toBeTruthy();

    // One queue, one header — no per-section empty states.
    expect(screen.queryByText('لا توجد طلبات معلقة')).not.toBeInTheDocument();
    expect(container.textContent).toContain('طلبات الباقات');
  });

  it('shows a single empty state when nothing is pending', async () => {
    render(
      <AdminRequestsView
        pendingGarages={[]}
        {...baseQueueProps}
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(await screen.findByText('لا توجد طلبات معلقة')).toBeInTheDocument();
    // The old duplicated empty states are gone.
    expect(screen.queryByText('لا توجد طلبات تسجيل معلقة')).not.toBeInTheDocument();
    expect(screen.queryByText('لا توجد طلبات رصيد معلقة')).not.toBeInTheDocument();
  });
});

describe('AdminRequestsView fail-loud queue state (owner audit finding #2)', () => {
  it('shows an explicit error + retry when the queue fetch fails — never a silent all-clear', () => {
    const onRetryQueues = vi.fn();
    render(
      <AdminRequestsView
        pendingGarages={[]}
        {...baseQueueProps}
        queuesError
        onRetryQueues={onRetryQueues}
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    screen.getByRole('button', { name: 'إعادة المحاولة' }).click();
    expect(onRetryQueues).toHaveBeenCalledTimes(1);
  });

  it('announces a truncated queue instead of silently showing a partial list', () => {
    render(
      <AdminRequestsView
        pendingGarages={[]}
        {...baseQueueProps}
        queuesTruncated
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('hides the truncation notice while the error banner is shown', () => {
    render(
      <AdminRequestsView
        pendingGarages={[]}
        {...baseQueueProps}
        queuesError
        queuesTruncated
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });
});

describe('AdminRequestsView confirmation actions', () => {
  it('confirms garage rejection before calling the reject handler', async () => {
    const handleRejectGarage = vi.fn().mockResolvedValue(undefined);
    render(
      <AdminRequestsView
        pendingGarages={[pendingGarage]}
        {...baseQueueProps}
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={handleRejectGarage}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'رفض' }));
    expect(handleRejectGarage).not.toHaveBeenCalled();

    fireEvent.click(await screen.findByRole('button', { name: 'تأكيد الرفض' }));
    await waitFor(() => expect(handleRejectGarage).toHaveBeenCalledWith(pendingGarage));
  });

  it('keeps the trimmed package rejection reason through the confirmation dialog', async () => {
    const rejectPackageRequest = vi.mocked(adminBillingService.rejectPackageRequest);
    rejectPackageRequest.mockClear();
    const request = {
      id: 'pkg-1',
      garageId: 'g2',
      garageName: 'جراج الرصيد',
      delegateId: 'd1',
      delegateName: 'مندوب الرصيد',
      packageId: 'pkg_month',
      packageName: 'شهر كامل',
      days: 30,
      priceEgp: 450,
      status: 'pending',
      createdAt: new Date('2026-10-24T08:00:00Z').getTime(),
      reviewedAt: null,
    } as any;
    render(
      <AdminRequestsView
        pendingGarages={[]}
        {...baseQueueProps}
        packageRequests={[request]}
        handleApproveGarage={vi.fn().mockResolvedValue(undefined)}
        handleRejectGarage={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'رفض' }));
    const input = screen.getByLabelText('سبب الرفض (اختياري)');
    fireEvent.input(input, { target: { value: '  المبلغ غير مطابق  ' } });
    fireEvent.blur(input);
    fireEvent.click(screen.getByRole('button', { name: 'تأكيد الرفض' }));

    await waitFor(() => expect(rejectPackageRequest).toHaveBeenCalledWith('pkg-1', 'المبلغ غير مطابق'));
  });
});
