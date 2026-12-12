/**
 * PR J (final pre-freeze cleanup) — admin credit history section tests.
 *
 * The admin per-garage details page now renders the same tamper-proof credit
 * history the garage dashboard has, reusing CreditGrantHistoryView directly
 * (same component, same service, same endpoint). These tests verify the
 * integration: the button opens the history overlay, and the overlay fetches
 * through the existing adminBillingService.getGarageCreditLedger.
 */
import { cleanup, render, screen, fireEvent } from '@testing-library/react';
import { afterEach, describe, expect, it, vi, beforeAll } from 'vitest';
import React from 'react';
import { ThemeProvider } from '../utils/ThemeContext';
import { ToastProvider } from '../hooks/toast';
import { AdminGarageDetailsView } from '../components/admin/AdminGarageDetailsView';
import type { Garage } from '../types';

const billingMocks = vi.hoisted(() => ({
  getGarageCreditLedger: vi.fn(),
}));

vi.mock('../services', () => {
  const _svc = {
    updateGarage: vi.fn().mockResolvedValue(true),
    getGarageById: vi.fn().mockResolvedValue(null),
    getDashboardSummary: vi.fn().mockResolvedValue({ entriesToday: 0 }),
    isPinTaken: vi.fn().mockResolvedValue({ taken: false }),
    subscribeToCreditGrantLogs: vi.fn(() => () => {}),
    subscribeToSubscribers: vi.fn(() => () => {}),
    subscribeToSystemConfig: vi.fn(() => () => {}),
  };
  return { garageService: _svc, garageDeletionService: _svc, vehicleService: _svc, delegateService: _svc, adminService: _svc, authService: _svc };
});

vi.mock('../services/adminBillingService', () => ({
  adminBillingService: billingMocks,
}));

vi.mock('../services/deviceSession', () => ({
  getDeviceSessionUser: () => null,
  getStoredSessionToken: () => '',
  ensureDeviceSession: vi.fn(async () => {
    throw new Error('no device session in test');
  }),
  setRoleSessionToken: vi.fn(),
  clearDeviceSession: vi.fn(),
}));

beforeAll(() => {
  global.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  global.IntersectionObserver = class IntersectionObserver {
    root = null;
    rootMargin = '';
    thresholds = [];
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
});

const mockGarage: Garage = {
  id: 'garage-history-test',
  name: 'جراج الاختبار',
  phone: '01012345678',
  pin: '12345',
  ownerPin: '12345',
  credits: 500,
  isLocked: false,
  isSuspended: false,
  carsInside: 5,
  todayCount: 10,
  todayRevenue: 100,
  totalVehiclesOut: 50,
  totalRevenue: 2000,
  hourlyRate: 15,
  overnightRate: 40,
  hasMonthlySubscribers: true,
  lastTransactionDate: '2026-12-01',
  status: 'approved',
  createdAt: new Date(),
};

const renderWithTheme = (ui: React.ReactElement) => {
  return render(<ThemeProvider><ToastProvider>{ui}</ToastProvider></ThemeProvider>);
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('PR J — admin credit history section', () => {
  it('renders the credit history button in the billing zone', () => {
    renderWithTheme(
      <AdminGarageDetailsView
        selectedGarageForDetails={mockGarage}
        setView={vi.fn()}
        setSelectedGarageForDetails={vi.fn()}
        setShowDeleteConfirm={vi.fn()}
        isLoading={false}
        setIsLoading={vi.fn()}
      />
    );

    expect(screen.getByText('سجل شحن الرصيد')).toBeTruthy();
  });

  it('opens the CreditGrantHistoryView overlay when the button is clicked', async () => {
    billingMocks.getGarageCreditLedger.mockResolvedValue([
      { id: 'grant-1', kind: 'paid_grant', amount: 200, totalBalanceAfter: 500, occurredAt: new Date('2026-12-01T10:00:00.000Z') },
    ]);

    renderWithTheme(
      <AdminGarageDetailsView
        selectedGarageForDetails={mockGarage}
        setView={vi.fn()}
        setSelectedGarageForDetails={vi.fn()}
        setShowDeleteConfirm={vi.fn()}
        isLoading={false}
        setIsLoading={vi.fn()}
      />
    );

    // Button is present
    const historyButton = screen.getByText('سجل شحن الرصيد');
    fireEvent.click(historyButton);

    // The overlay fetches via adminBillingService.getGarageCreditLedger
    expect(billingMocks.getGarageCreditLedger).toHaveBeenCalledWith('garage-history-test');

    // The grant amount appears in the overlay (only rendered by
    // CreditGrantHistoryView, not by the button)
    expect(await screen.findByText('+٢٠٠ رصيد')).toBeTruthy();
    expect(screen.getByText(/الرصيد بعد الشحن/)).toBeTruthy();
  });

  it('renders the empty state when the ledger has no paid grants', async () => {
    billingMocks.getGarageCreditLedger.mockResolvedValue([]);

    renderWithTheme(
      <AdminGarageDetailsView
        selectedGarageForDetails={mockGarage}
        setView={vi.fn()}
        setSelectedGarageForDetails={vi.fn()}
        setShowDeleteConfirm={vi.fn()}
        isLoading={false}
        setIsLoading={vi.fn()}
      />
    );

    fireEvent.click(screen.getByText('سجل شحن الرصيد'));

    expect(await screen.findByText('لسه مفيش شحن مسجل للجراج ده.')).toBeTruthy();
  });
});
