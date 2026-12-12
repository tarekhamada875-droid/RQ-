/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import React from 'react';
import { ThemeProvider } from '../utils/ThemeContext';
import { ToastProvider } from '../hooks/toast';
import { AdminGarageDetailsView } from '../components/admin/AdminGarageDetailsView';
import { GarageDashboardView } from '../components/garage/GarageDashboardView';
import { GarageInputProvider } from '../hooks/garageInput';

const { vehicleOpsState } = vi.hoisted(() => ({
  vehicleOpsState: {
    setSelectedVehicle: () => {},
    handleCheckIn: () => {},
    isLoading: false,
    loadingType: null as string | null,
    selectedVehicle: null,
    knownInsideVehicles: [] as unknown[],
  },
}));

vi.mock('../hooks/vehicleOpsContext', () => ({
  VehicleOpsProvider: ({ children }: any) => children,
  useVehicleOps: () => vehicleOpsState,
}));

vi.mock('../hooks/garageDataContext', () => ({
  GarageDataProvider: ({ children }: any) => children,
  useGarageData: () => ({ garageLiveStatus: 'live' }),
}));
import { LandscapeMobileView } from '../components/layout/LandscapeMobileView';
import { ErrorBoundary } from '../components/layout/ErrorBoundary';
import { GarageSubscriptionCard } from '../components/garage/dashboard/GarageSubscriptionCard';
import { GarageActiveCountCard } from '../components/garage/dashboard/GarageActiveCountCard';
import { GarageDashboardHeaderAndDrawer } from '../components/garage/dashboard/GarageDashboardHeaderAndDrawer';
import { AdminGarageHeroAndStats } from '../components/admin/garage-details/AdminGarageHeroAndStats';
import { AdminGarageFinancialsSection } from '../components/admin/garage-details/AdminGarageFinancialsSection';
import type { Garage } from '../types';

// Mock audio soundManager
vi.mock('../utils/sounds', () => ({
  soundManager: {
    play: vi.fn(),
  },
}));

// Mock named services
vi.mock('../services', () => { const _svc = {
    updateGarage: vi.fn().mockResolvedValue(true),
    getGarageById: vi.fn().mockResolvedValue(null),
    getDashboardSummary: vi.fn().mockResolvedValue({ entriesToday: 0 }),
    isPinTaken: vi.fn().mockResolvedValue({ taken: false }),
    subscribeToCreditGrantLogs: vi.fn(() => () => {}),
    subscribeToSubscribers: vi.fn(() => () => {}),
    subscribeToSystemConfig: vi.fn((cb) => {
      cb({ adminColor: '#FF7000' });
      return () => {};
    }),
  }; return { garageService: _svc, garageDeletionService: _svc, vehicleService: _svc, delegateService: _svc, adminService: _svc, authService: _svc }; });

// Mock firebase auth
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
  // Global mocks for DOM observers in jsdom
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
  id: 'garage_test_1',
  name: 'جراج النصر النموذجي',
  phone: '01012345678',
  pin: '12345',
  ownerPin: '12345',
  credits: 1500,
  isLocked: false,
  isSuspended: false,
  carsInside: 12,
  todayCount: 25,
  todayRevenue: 450,
  totalVehiclesOut: 320,
  totalRevenue: 6400,
  hourlyRate: 15,
  overnightRate: 40,
  hasMonthlySubscribers: true,
  lastTransactionDate: '2026-09-25',
  status: 'approved',
  createdAt: new Date(),
};

const renderWithTheme = (ui: React.ReactElement) => {
  return render(<ThemeProvider><ToastProvider>{ui}</ToastProvider></ThemeProvider>);
};

// PERF (audit 2026-11-08): FastInput uses a native 'input' event listener,
// not React's onChange. fireEvent.change fires a React synthetic 'change'
// event which FastInput doesn't see. To fill a FastInput in tests, we must
// set the DOM value directly and dispatch a native 'input' event, then
// blur to trigger onCommit.
//
// (Kept as a note for the next person who needs to fill a FastInput here.)

describe('Modularized Admin Components Integrity', () => {
  it('renders AdminGarageHeroAndStats with correct status and KPI stats', () => {
    const onToggleLock = vi.fn();
    const onOpenEditPin = vi.fn();

    renderWithTheme(
      <AdminGarageHeroAndStats
        garage={mockGarage}
       
        isUpdatingLock={false}
        onToggleLock={onToggleLock}
        onOpenEditPin={onOpenEditPin}
      />
    );

    expect(screen.getByText('جراج النصر النموذجي')).toBeDefined();
    expect(screen.getByText('01012345678')).toBeDefined();
    expect(screen.getByText('نشط')).toBeDefined();

    // Trigger lock button
    const lockBtn = screen.getByText('إيقاف الخدمة فوراً');
    fireEvent.click(lockBtn);
    expect(onToggleLock).toHaveBeenCalledTimes(1);
  });

  it('renders current non-wallet financial settings', () => {
    const onToggleMonthly = vi.fn();

    renderWithTheme(
      <AdminGarageFinancialsSection
        garage={mockGarage}
       
        onToggleMonthlySubscribers={onToggleMonthly}
      />
    );

    expect(screen.getByText('خدمة المشتركين الشهريين / الإيواء')).toBeDefined();
    expect(screen.queryByText(/\+1 يوم مجاني/)).toBeNull();
    expect(screen.queryByText(/ج\.م ثابتة تلقائياً/)).toBeNull();
    expect(screen.queryByText('رصيد المحفظة الحالي')).toBeNull();
    expect(screen.queryByText('شحن الرصيد الآن')).toBeNull();
  });

  it('renders complete AdminGarageDetailsView orchestrator and navigates back', () => {
    const setView = vi.fn();
    const setSelected = vi.fn();
    const setShowDelete = vi.fn();

    renderWithTheme(
      <AdminGarageDetailsView
        selectedGarageForDetails={mockGarage}
        setView={setView}
        setSelectedGarageForDetails={setSelected}
        setShowDeleteConfirm={setShowDelete}
        isLoading={false}
        setIsLoading={vi.fn()}
      />
    );

    // Garage title rendered in header and hero
    expect(screen.getAllByText('جراج النصر النموذجي').length).toBeGreaterThanOrEqual(1);

    // Back button triggers setView('admin_dashboard')
    const backBtn = screen.getByTitle('رجوع');
    fireEvent.click(backBtn);
    expect(setView).toHaveBeenCalledWith('admin_dashboard');
    expect(setSelected).toHaveBeenCalledWith(null);
  });
});

describe('Modularized Garage Dashboard Components Integrity', () => {
  it('renders the live pill in the slim header next to the garage name (PR N relocation)', () => {
    const headerGarage = { ...mockGarage, name: 'جراج الاختبار' } as any;
    renderWithTheme(
      <GarageDashboardHeaderAndDrawer
        garage={headerGarage}
        isInputFocused={false}
        isMenuOpen={false}
        setIsMenuOpen={() => {}}
        expiringSubscribersCount={0}
        hasNewCreditGrant={false}
        onNavigateOverlay={() => {}}
        onLogout={() => {}}
        liveStatus="live"
      />
    );

    const pill = screen.getByLabelText('مباشر');
    expect(pill).toHaveTextContent('مباشر');
    expect(pill).toHaveClass('bg-white/85');
    // The pill lives next to the garage-name chip, inside the header row.
    const nameChip = screen.getByText('جراج الاختبار');
    expect(nameChip.closest('header')).toContainElement(pill);
  });

  it('renders the reconnecting pill in the slim header with the amber state', () => {
    renderWithTheme(
      <GarageDashboardHeaderAndDrawer
        garage={mockGarage}
        isInputFocused={false}
        isMenuOpen={false}
        setIsMenuOpen={() => {}}
        expiringSubscribersCount={0}
        hasNewCreditGrant={false}
        onNavigateOverlay={() => {}}
        onLogout={() => {}}
        liveStatus="reconnecting"
      />
    );

    const pill = screen.getByLabelText('جاري إعادة الاتصال');
    expect(pill).toHaveTextContent('جاري إعادة الاتصال');
  });

  it('renders no live pill in the header when connecting or undefined', () => {
    const { rerender } = renderWithTheme(
      <GarageDashboardHeaderAndDrawer
        garage={mockGarage}
        isInputFocused={false}
        isMenuOpen={false}
        setIsMenuOpen={() => {}}
        expiringSubscribersCount={0}
        hasNewCreditGrant={false}
        onNavigateOverlay={() => {}}
        onLogout={() => {}}
        liveStatus="connecting"
      />
    );

    expect(screen.queryByLabelText('مباشر')).toBeNull();
    expect(screen.queryByLabelText('جاري إعادة الاتصال')).toBeNull();

    // undefined should also render nothing
    rerender(
      <ThemeProvider>
        <GarageDashboardHeaderAndDrawer
          garage={mockGarage}
          isInputFocused={false}
          isMenuOpen={false}
          setIsMenuOpen={() => {}}
          expiringSubscribersCount={0}
          hasNewCreditGrant={false}
          onNavigateOverlay={() => {}}
          onLogout={() => {}}
        />
      </ThemeProvider>
    );
    expect(screen.queryByLabelText('مباشر')).toBeNull();
    expect(screen.queryByLabelText('جاري إعادة الاتصال')).toBeNull();
  });

  it('renders NO live pill in GarageActiveCountCard (prop removed, PR N)', () => {
    renderWithTheme(<GarageActiveCountCard count={3} shimmerColor="#f59e0b" />);

    expect(screen.queryByLabelText('مباشر')).toBeNull();
    expect(screen.queryByLabelText('جاري إعادة الاتصال')).toBeNull();
  });

  it('does not render the retired subscription-wallet card for legacy garages', () => {
    renderWithTheme(
      <GarageSubscriptionCard
        garage={mockGarage}
      />
    );

    expect(screen.queryByText('الرصيد المتبقي')).toBeNull();
  });

  it('shows only the total credit on the dashboard card (single bucket)', () => {
    const creditGarage = { ...mockGarage, billingModel: 'prepaid_credits', credits: 15 } as any;

    renderWithTheme(<GarageSubscriptionCard garage={creditGarage} />);
    // Credit balance displays Arabic-Indic digits (١٥) per garage-interface UX rule.
    expect(screen.getByText('١٥')).toBeDefined();
    // The per-bucket breakdown has been retired with the single-bucket model.
    expect(screen.queryByText(/Paid: 12/)).toBeNull();
  });

  it('shows a low-credit indicator at 50 credits and a critical indicator at 10 credits', () => {
    const lowCreditGarage = { ...mockGarage, billingModel: 'prepaid_credits', credits: 50 } as any;
    const { rerender } = renderWithTheme(<GarageSubscriptionCard garage={lowCreditGarage} />);

    expect(screen.getByTestId('low-credit-indicator')).toHaveTextContent('رصيدك بيخلص');
    expect(screen.queryByText('اشحن الآن')).toBeNull();

    const criticalCreditGarage = { ...lowCreditGarage, credits: 10 } as any;
    rerender(<ThemeProvider><GarageSubscriptionCard garage={criticalCreditGarage} /></ThemeProvider>);
    expect(screen.getByTestId('low-credit-indicator')).toHaveTextContent('آخر رصيد');
    expect(screen.queryByText('اشحن الآن')).toBeNull();
  });

  it('renders the low-credit warning as the red odometer roller (owner pick)', () => {
    const lowCreditGarage = { ...mockGarage, billingModel: 'prepaid_credits', credits: 50 } as any;
    const { rerender } = renderWithTheme(<GarageSubscriptionCard garage={lowCreditGarage} />);

    const indicator = screen.getByTestId('low-credit-indicator');
    expect(indicator).toHaveClass('credit-warning-board');
    expect(indicator).not.toHaveClass('credit-warning-critical');
    // Seamless loop: first and last items carry the same state message.
    const items = indicator.querySelectorAll('.credit-warning-item');
    expect(items).toHaveLength(3);
    expect(items[0].textContent).toContain('رصيدك بيخلص');
    expect(items[1].textContent).toContain('رصيدك بيخلص');
    expect(items[2].textContent).toContain('رصيدك بيخلص');
    expect(items[0].textContent).toEqual(items[2].textContent);
    // Guard: all 3 credit-warning-item tracks must contain the exact same text
    // (prevents the ticker typo from returning).
    expect(items[0].textContent).toEqual(items[1].textContent);
    expect(items[1].textContent).toEqual(items[2].textContent);
    // The rolling track is decorative — the message stays readable for AT.
    expect(indicator.querySelector('.credit-warning-odo')).toHaveAttribute('aria-hidden', 'true');
    expect(indicator.querySelector('.credit-warning-track')).toHaveClass('credit-warning-track');
    // Owner request 2026-12-10: while the warning is up, the card grows
    // taller so the number clears the board — and the visible label is gone.
    expect(indicator.closest('.credit-warning-active')).not.toBeNull();
    expect(screen.queryByText('إجمالي الرصيد')).toBeNull();

    rerender(<ThemeProvider><GarageSubscriptionCard garage={{ ...lowCreditGarage, credits: 10 } as any} /></ThemeProvider>);
    expect(screen.getByTestId('low-credit-indicator')).toHaveClass('credit-warning-critical');
  });

  it('shows staggered digital rain across the credit card after a deduction', () => {
    const initialGarage = { ...mockGarage, billingModel: 'prepaid_credits', credits: 15 } as any;
    const deductedGarage = { ...initialGarage, credits: 13 };
    const { rerender } = renderWithTheme(<GarageSubscriptionCard garage={initialGarage} />);

    rerender(<ThemeProvider><ToastProvider><GarageSubscriptionCard garage={deductedGarage} /></ToastProvider></ThemeProvider>);

    expect(screen.getByTestId('credit-debit-feedback')).toBeDefined();
    const arrows = screen.getAllByTestId('credit-debit-arrow');
    expect(arrows).toHaveLength(5);
    // Center-out order: center first, then inner pair, then outer pair
    expect(arrows[0]).toHaveClass('credit-debit-arrow-center');
    expect(arrows[1]).toHaveClass('credit-debit-arrow-inner-left');
    expect(arrows[2]).toHaveClass('credit-debit-arrow-inner-right');
    expect(arrows[3]).toHaveClass('credit-debit-arrow-outer-left');
    expect(arrows[4]).toHaveClass('credit-debit-arrow-outer-right');
    arrows.forEach((track) => {
      expect(track.tagName.toLowerCase()).toBe('span');
      // Digital-rain costume: one main light streak per track, no SVG arrows.
      expect(track.querySelector('.credit-debit-rain')).not.toBeNull();
      expect(track.querySelector('.credit-debit-rain-thin')).toBeNull();
      expect(track.querySelector('svg')).toBeNull();
    });
    // Fainter thin companions ride their own tracks, one per position.
    const thin = screen.getAllByTestId('credit-debit-arrow-thin');
    expect(thin).toHaveLength(5);
    thin.forEach((track) => {
      expect(track).toHaveClass('credit-debit-arrow-thin');
      expect(track.querySelector('.credit-debit-rain-thin')).not.toBeNull();
    });
  });

  it('renders GarageDashboardView orchestrator with plate registration and menu drawer triggers', () => {
    renderWithTheme(
      <GarageInputProvider>
      <GarageDashboardView
        garage={mockGarage}
        closeKeyboard={vi.fn()}
        onLogout={vi.fn()}
        showToast={vi.fn()}
        showSubscribers={false}
        setShowSubscribers={vi.fn()}
      />
      </GarageInputProvider>
    );

    // Garage name is in header
    expect(screen.getByText('جراج النصر النموذجي')).toBeDefined();
    // Brand footer was moved to the Terms page (not on dashboard anymore)
    expect(screen.queryByText('أرق لتطوير البرمجيات')).not.toBeInTheDocument();
  });

  it('hides the persistent balance card and shows the SmartActionPrompt above the still-usable registration card when credits = 0', () => {
    // Depleted garage: credits = 0, prepaid_credits billing model
    const depletedGarage = { ...mockGarage, billingModel: 'prepaid_credits' as const, credits: 0 };

    renderWithTheme(
      <GarageInputProvider>
      <GarageDashboardView
        garage={depletedGarage}
        closeKeyboard={vi.fn()}
        onLogout={vi.fn()}
        showToast={vi.fn()}
        showSubscribers={false}
        setShowSubscribers={vi.fn()}
      />
      </GarageInputProvider>
    );

    // The persistent balance card (with "آخر رصيد" badge) is gone
    expect(screen.queryByTestId('low-credit-indicator')).not.toBeInTheDocument();
    // The payment wall renders above the registration card (not instead of it)
    expect(screen.getByText('رصيدك خلص')).toBeInTheDocument();
    // Checkout must stay reachable at 0 balance: the plate keypad is still mounted
    expect(screen.getByRole('textbox', { name: 'رقم لوحة السيارة' })).toBeInTheDocument();

    // Owner rule (2026-12-04): while the keypad is open the wall hides —
    // same rule as the persistent balance card. Opening the keypad = clicking
    // the plate display area (the textbox's parent div).
    fireEvent.click(screen.getByRole('textbox', { name: 'رقم لوحة السيارة' }).parentElement as HTMLElement);
    expect(screen.queryByText('رصيدك خلص')).not.toBeInTheDocument();
    // The keypad itself stays open and usable
    expect(screen.getByRole('textbox', { name: 'رقم لوحة السيارة' })).toBeInTheDocument();

    // Owner rule (2026-12-04): at 0 credit the check-in buttons are hidden —
    // they were dead ends whose only outcome was the INSUFFICIENT_CREDITS toast.
    expect(screen.queryByText('ساعة')).not.toBeInTheDocument();
    expect(screen.queryByText('مبيت')).not.toBeInTheDocument();
  });

  it('shows exactly one progress surface per vehicle operation — no separate status strip beside the in-place spinner (owner bug report 2026-12-10)', () => {
    // The old UX-C strip narrated the same operation that the tapped button's
    // spinner was already showing — two "working on it" indicators for one
    // tap (and, before that, a progress toast on top). The in-place spinner
    // on the control the owner pressed is the single progress surface now.
    const stripTexts = [
      'جاري تسجيل دخول السيارة...',
      'جاري تسجيل خروج السيارة...',
      'جاري حذف السيارة...',
      'جاري تنفيذ العملية...',
    ];

    vehicleOpsState.isLoading = true;
    try {
      for (const loadingType of ['hourly', 'overnight', 'checkout', 'delete', 'general']) {
        vehicleOpsState.loadingType = loadingType;
        const { unmount } = renderWithTheme(
          <GarageInputProvider>
            <GarageDashboardView
              garage={mockGarage}
              closeKeyboard={vi.fn()}
              onLogout={vi.fn()}
              showToast={vi.fn()}
              showSubscribers={false}
              setShowSubscribers={vi.fn()}
            />
          </GarageInputProvider>
        );
        for (const text of stripTexts) {
          expect(screen.queryByText(text)).not.toBeInTheDocument();
        }
        unmount();
      }
    } finally {
      vehicleOpsState.isLoading = false;
      vehicleOpsState.loadingType = null;
    }
  });
});

describe('Arabic-only shared interface', () => {
  it('renders landscape tariff labels and currency only in Arabic', () => {
    render(<LandscapeMobileView garage={mockGarage} />);

    expect(screen.getByText('تعريفة الساعة')).toBeDefined();
    expect(screen.getByText('المبيت')).toBeDefined();
    expect(screen.getAllByText('جنيه مصري')).toHaveLength(2);
    expect(screen.queryByText('TARIFF PER HOUR')).toBeNull();
    expect(screen.queryByText('OVERNIGHT STAY')).toBeNull();
    expect(screen.queryByText('EGP / جنيه')).toBeNull();
  });

  it('does not expose internal exception details in the error recovery screen', () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const BrokenChild = () => {
      throw new Error('sensitive_internal_error_detail');
    };

    render(
      <ErrorBoundary>
        <BrokenChild />
      </ErrorBoundary>
    );

    expect(screen.getByText('عفواً، حدث خطأ مفاجئ')).toBeDefined();
    expect(screen.getByText('تنشيط الصفحة الآن')).toBeDefined();
    expect(screen.queryByText('sensitive_internal_error_detail')).toBeNull();
    consoleError.mockRestore();
  });
});
