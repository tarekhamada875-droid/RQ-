import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Delegate } from '../../types';
import { DelegateDashboardView } from './DelegateDashboardView';

vi.mock('../../utils/ThemeContext', () => ({
  useTheme: () => ({ theme: 'light', toggleTheme: vi.fn() })
}));
vi.mock('../../hooks/useSystemConfig', () => ({ useSystemConfig: () => ({}) }));
vi.mock('../../hooks/toast', () => ({
  useToast: () => ({ showToast: vi.fn(), toast: null, clearToast: vi.fn() })
}));
vi.mock('../ui/FitText', () => ({ FitText: ({ children }: { children: React.ReactNode }) => <span>{children}</span> }));
vi.mock('../modals/TermsAndConditionsModal', () => ({ TermsAndConditionsModal: () => null }));

// Delegates are onboarding-only (owner decision 2027-01): the dashboard must
// never call any package-request or package-sales API. Every method the old
// flow used is a spy here — if the dashboard calls ANY of them, a test fails.
const delegateServiceSpies = {
  createPackageRequest: vi.fn(),
  listMyPackageRequests: vi.fn(),
  listMyPackageSales: vi.fn(),
  listPackages: vi.fn(),
};
vi.mock('../../services/delegateService', () => ({
  delegateService: delegateServiceSpies,
}));

// Default mock for the delegate dashboard context
const delegateDashboardMock = {
  delegatePagination: undefined,
  delegateListsLoading: false,
  delegateListsError: false,
  delegateDashboardLoading: false,
  delegateDashboardError: false,
  onRetryDelegateDashboard: undefined,
  onLoadMoreDelegateGarages: undefined,
};
vi.mock('../../hooks/delegateDashboardContext', () => ({
  DelegateDashboardProvider: ({ children }: any) => children,
  useDelegateDashboard: () => delegateDashboardMock,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function renderDelegateDashboard(
  createGarageResult = true,
  dashboardState: {
    delegateDashboardLoading?: boolean;
    delegateDashboardError?: boolean;
    delegateListsError?: boolean;
    onRetryDelegateDashboard?: () => void;
    onLoadMoreDelegateGarages?: () => void;
    delegatePagination?: {
      createdGarages: { hasMore: boolean; nextCursor: string | null };
      referredGarages: { hasMore: boolean; nextCursor: string | null };
    };
  } = {}
) {
  // Update the mock with test-specific values
  Object.assign(delegateDashboardMock, {
    delegateDashboardLoading: false,
    delegateDashboardError: false,
    delegateListsError: false,
    onRetryDelegateDashboard: undefined,
    onLoadMoreDelegateGarages: undefined,
    delegatePagination: undefined,
    ...dashboardState,
  });

  const delegate = {
    id: 'delegate_1',
    name: 'Test Delegate',
    phone: '01000000000',
    pin: '12345678',
    role: 'delegate',
    createdAt: new Date(0),
  } as Delegate;
  const onCreateGarage = vi.fn(async (_event: React.FormEvent<HTMLFormElement>) => createGarageResult);

  render(
    <DelegateDashboardView
      delegate={delegate}
      allGarages={[]}
      onLogout={vi.fn()}
      onCreateGarage={onCreateGarage}
      isLoading={false}
    />
  );

  return { onCreateGarage };
}

describe('DelegateDashboardView garage application access', () => {
  it('shows loading state instead of an empty result while the dashboard loads', () => {
    renderDelegateDashboard(true, { delegateDashboardLoading: true });

    expect(screen.getByRole('status')).toHaveTextContent('بنجيب جراجاتك');
    expect(screen.queryByText('لا توجد جراجات مطابقة للبحث')).not.toBeInTheDocument();
  });

  it('shows a retryable error when the initial dashboard load fails', () => {
    const onRetryDelegateDashboard = vi.fn();
    renderDelegateDashboard(true, {
      delegateDashboardError: true,
      onRetryDelegateDashboard
    });

    expect(screen.getAllByRole('alert')[0]).toHaveTextContent('مش قادرين نجيب جراجاتك');
    fireEvent.click(screen.getByRole('button', { name: 'إعادة المحاولة' }));
    expect(onRetryDelegateDashboard).toHaveBeenCalledOnce();
    expect(screen.queryByText('لا توجد جراجات مطابقة للبحث')).not.toBeInTheDocument();
  });

  it('surfaces pagination errors while keeping the load-more action available', () => {
    renderDelegateDashboard(true, {
      delegateListsError: true,
      delegatePagination: {
        createdGarages: { hasMore: true, nextCursor: 'created-cursor' },
        referredGarages: { hasMore: false, nextCursor: null }
      },
      onLoadMoreDelegateGarages: vi.fn()
    });

    expect(screen.getAllByRole('alert').find(a => a.textContent?.includes('تعذر تحميل المزيد من الجراجات'))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'عرض المزيد من الجراجات' })).toBeInTheDocument();
  });

  it('shows and opens the application form', () => {
    renderDelegateDashboard();
    fireEvent.click(screen.getByRole('button', { name: 'افتح جراج جديد' }));

    expect(screen.getByRole('heading', { name: 'طلب إنشاء جراج جديد' })).toBeInTheDocument();
    expect(screen.getByText('الطلب هيروح للإدارة للمراجعة، والجراج مش هيتفعّل غير بعد الموافقة.')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('جراج التوفيق')).toBeInTheDocument();
  });

  it('prevents native submit and preserves the request draft when creation returns false', async () => {
    const { onCreateGarage } = renderDelegateDashboard(false);
    fireEvent.click(screen.getByRole('button', { name: 'افتح جراج جديد' }));

    const nameInput = screen.getByPlaceholderText('جراج التوفيق');
    fireEvent.change(nameInput, { target: { value: 'Test garage request draft' } });
    const form = nameInput.closest('form');
    if (!form) throw new Error('Delegate garage request form was not rendered');
    fireEvent.submit(form);

    await waitFor(() => expect(onCreateGarage).toHaveBeenCalledTimes(1));
    expect(onCreateGarage.mock.calls[0][0].defaultPrevented).toBe(true);
    expect(screen.getByRole('heading', { name: 'طلب إنشاء جراج جديد' })).toBeInTheDocument();
    expect(screen.getByPlaceholderText('جراج التوفيق')).toHaveValue('Test garage request draft');
  });

  it('closes the request form after successful creation', async () => {
    const { onCreateGarage } = renderDelegateDashboard(true);
    fireEvent.click(screen.getByRole('button', { name: 'افتح جراج جديد' }));

    const nameInput = screen.getByPlaceholderText('جراج التوفيق');
    fireEvent.change(nameInput, { target: { value: 'Test garage request' } });
    const form = nameInput.closest('form');
    if (!form) throw new Error('Delegate garage request form was not rendered');
    fireEvent.submit(form);

    await waitFor(() => expect(onCreateGarage).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'طلب إنشاء جراج جديد' })).not.toBeInTheDocument());
  });

  // Regression for delegate PIN policy (2026-11-15): delegates must never
  // see, set, or transmit a garage's PIN. The Worker generates the PIN
  // server-side; admin delivers it to the owner by phone, out of band.
  // If this test ever fails, someone re-added a PIN field to the delegate
  // create-garage modal — that's a security regression.
  it('does NOT render a PIN field in the create-garage modal (server-generated)', () => {
    renderDelegateDashboard();
    fireEvent.click(screen.getByRole('button', { name: 'افتح جراج جديد' }));

    // The modal must have name, hourlyRate, overnightRate — but no PIN input,
    // no PIN label, no "regenerate PIN" button.
    expect(screen.getByPlaceholderText('جراج التوفيق')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('10 ج.م')).toBeInTheDocument();
    expect(screen.getByPlaceholderText('50 ج.م')).toBeInTheDocument();

    // No element labeled as the PIN input should be present. The previous
    // modal had a read-only PIN input with a RefreshCw "regenerate" button.
    expect(screen.queryByLabelText('رمز الدخول (PIN)')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('توليد رقم سري عشوائي')).not.toBeInTheDocument();
    // Defensive: no input with name="pin" should exist in the form at all.
    const form = screen.getByPlaceholderText('جراج التوفيق').closest('form');
    expect(form?.querySelector('input[name="pin"]')).toBeNull();
  });
});

describe('DelegateDashboardView is onboarding-only (owner decision 2027-01)', () => {
  it('never fetches package requests or package sales — no delegate renewal surface', async () => {
    renderDelegateDashboard();

    // Give any (forbidden) effect a chance to fire.
    await waitFor(() => expect(screen.getByRole('button', { name: 'افتح جراج جديد' })).toBeInTheDocument());
    expect(delegateServiceSpies.createPackageRequest).not.toHaveBeenCalled();
    expect(delegateServiceSpies.listMyPackageRequests).not.toHaveBeenCalled();
    expect(delegateServiceSpies.listMyPackageSales).not.toHaveBeenCalled();
    expect(delegateServiceSpies.listPackages).not.toHaveBeenCalled();
  });

  it('renders no package-request button, badge, or sales list on garage cards', () => {
    renderDelegateDashboard();

    expect(screen.queryByRole('button', { name: 'طلب باقة' })).not.toBeInTheDocument();
    expect(screen.queryByText(/طلب باقة قيد المراجعة/)).not.toBeInTheDocument();
    expect(screen.queryByText(/تم رفض طلب الباقة/)).not.toBeInTheDocument();
    expect(screen.queryByText('سجل مبيعاتك')).not.toBeInTheDocument();
  });

  it('renders no package-request error strip (that polling no longer exists)', () => {
    renderDelegateDashboard();

    expect(screen.queryByText(/تعذّر تحميل حالة طلبات الباقات/)).not.toBeInTheDocument();
  });
});
