/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeAll } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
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
import { GarageActiveCountCard, holdCounterForLanding, releaseCounterLanding } from '../components/garage/dashboard/GarageActiveCountCard';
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
    isPinTaken: vi.fn().mockResolvedValue({ taken: false }),
    subscribeToSubscribers: vi.fn(() => () => {}),
    subscribeToSystemConfig: vi.fn((cb) => {
      cb({ adminColor: '#16A34A' });
      return () => {};
    }),
  }; return { garageService: _svc, garageDeletionService: _svc, delegateService: _svc, adminService: _svc, authService: _svc }; });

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
  packageEndsAt: Date.now() + 20 * 24 * 60 * 60 * 1000,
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
  it('renders NO live/reconnecting pill at all (Phase 5: live room deleted)', () => {
    const headerGarage = { ...mockGarage, name: 'جراج الاختبار' } as any;
    renderWithTheme(
      <GarageDashboardHeaderAndDrawer
        garage={headerGarage}
        isInputFocused={false}
        isMenuOpen={false}
        setIsMenuOpen={() => {}}
        expiringSubscribersCount={0}
        onNavigateOverlay={() => {}}
        onLogout={() => {}}
      />
    );

    expect(screen.queryByLabelText('مباشر')).toBeNull();
    expect(screen.queryByLabelText('جاري إعادة الاتصال')).toBeNull();
    // The garage-name chip still renders in the header row.
    expect(screen.getByText('جراج الاختبار').closest('header')).not.toBeNull();
  });

  it('renders NO live pill in GarageActiveCountCard (prop removed, PR N)', () => {
    renderWithTheme(<GarageActiveCountCard count={3} shimmerColor="#f59e0b" />);

    expect(screen.queryByLabelText('مباشر')).toBeNull();
    expect(screen.queryByLabelText('جاري إعادة الاتصال')).toBeNull();
  });

  it('puts the phrase inside the colored bar (owner demo decision — label on the bar, no icon)', () => {
    renderWithTheme(<GarageActiveCountCard count={3} shimmerColor="#f59e0b" />);

    const label = screen.getByText('السيارات بالداخل');
    expect((label.parentElement as HTMLElement).style.backgroundColor).toBe('rgb(245, 158, 11)');
  });

  it('freezes the shown number while a plate is falling and reveals it on landing (owner rule: adds up once it lands)', () => {
    const { rerender } = renderWithTheme(<GarageActiveCountCard count={3} shimmerColor="#f59e0b" />);
    expect(screen.getByTestId('inside-count-digits').textContent).toContain('٣');

    holdCounterForLanding();
    rerender(<ThemeProvider><ToastProvider><GarageActiveCountCard count={4} shimmerColor="#f59e0b" /></ToastProvider></ThemeProvider>);
    expect(screen.getByTestId('inside-count-digits').textContent).toContain('٣');

    act(() => {
      releaseCounterLanding();
    });
    expect(screen.getByTestId('inside-count-digits').textContent).toContain('٤');
  });

  it('counts overlapping holds (owner live report 2026-12-17: counter stuck then jumped) — the first landing cannot reveal while another plate is airborne', () => {
    const { rerender } = renderWithTheme(<GarageActiveCountCard count={2} shimmerColor="#f59e0b" />);

    holdCounterForLanding();
    holdCounterForLanding();
    rerender(<ThemeProvider><ToastProvider><GarageActiveCountCard count={4} shimmerColor="#f59e0b" /></ToastProvider></ThemeProvider>);
    expect(screen.getByTestId('inside-count-digits').textContent).toContain('٢');

    act(() => {
      releaseCounterLanding();
    });
    // One plate landed, the other is still airborne — the reveal waits.
    expect(screen.getByTestId('inside-count-digits').textContent).toContain('٢');

    act(() => {
      releaseCounterLanding();
    });
    expect(screen.getByTestId('inside-count-digits').textContent).toContain('٤');
  });

  it('renders nothing for a garage with no package expiry stamped', () => {
    const { container } = renderWithTheme(
      <GarageSubscriptionCard garage={{ ...mockGarage, packageEndsAt: undefined } as any} />
    );
    expect(container.firstChild).toBeNull();
  });

  it('shows only the days remaining, name dropped and days on one line', () => {
    const pkgGarage = {
      ...mockGarage,
      packageEndsAt: Date.now() + 20 * 24 * 60 * 60 * 1000,
      packageName: 'شهر كامل',
    } as any;

    renderWithTheme(<GarageSubscriptionCard garage={pkgGarage} />);
    expect(screen.queryByText('شهر كامل')).toBeNull();
    const counter = screen.getByRole('status').querySelector('[aria-live="polite"]') as HTMLElement;
    expect(counter).toBeDefined();
    expect(counter.children).toHaveLength(2);
    expect(counter.firstChild?.textContent).toBe('20');
    expect(screen.getByText('يوم').parentElement).toBe(counter);
    expect(screen.queryByTestId('package-warning-indicator')).toBeNull();
  });

  it('warns in the last 5 days and goes red once the package expired', () => {
    const lowGarage = { ...mockGarage, packageEndsAt: Date.now() + 3 * 24 * 60 * 60 * 1000 } as any;
    const { rerender } = renderWithTheme(<GarageSubscriptionCard garage={lowGarage} />);
    expect(screen.getByTestId('package-warning-indicator')).toHaveTextContent('الباقة على وشك الانتهاء');

    const expiredGarage = { ...mockGarage, packageEndsAt: Date.now() - 24 * 60 * 60 * 1000 } as any;
    rerender(<ThemeProvider><ToastProvider><GarageSubscriptionCard garage={expiredGarage} /></ToastProvider></ThemeProvider>);
    expect(screen.getByTestId('package-warning-indicator')).toHaveTextContent('انتهت الباقة');
    expect(screen.getByText('0')).toBeDefined();
  });

  it('the notebook expiry WINS over a stale feed snapshot (offline display must match enforcement)', () => {
    const staleFeedGarage = { ...mockGarage, packageEndsAt: Date.now() + 20 * 24 * 60 * 60 * 1000 } as any;
    const notebookExpired = Date.now() - 24 * 60 * 60 * 1000;
    renderWithTheme(
      <GarageSubscriptionCard
        garage={staleFeedGarage}
        notebookHasProfile={true}
        notebookPackageEndsAt={notebookExpired}
      />
    );
    expect(screen.getByTestId('package-warning-indicator')).toHaveTextContent('انتهت الباقة');
  });

  it('a notebook profile with NO stamped expiry hides the card even if the feed has one', () => {
    const feedGarage = { ...mockGarage, packageEndsAt: Date.now() + 20 * 24 * 60 * 60 * 1000 } as any;
    const { container } = renderWithTheme(
      <GarageSubscriptionCard garage={feedGarage} notebookHasProfile={true} notebookPackageEndsAt={null} />
    );
    expect(container.firstChild).toBeNull();
  });

  it('without a notebook profile the card falls back to the feed snapshot', () => {
    const feedGarage = { ...mockGarage, packageEndsAt: Date.now() + 20 * 24 * 60 * 60 * 1000 } as any;
    renderWithTheme(
      <GarageSubscriptionCard garage={feedGarage} notebookHasProfile={false} notebookPackageEndsAt={null} />
    );
    expect(screen.queryByTestId('package-warning-indicator')).toBeNull();
    expect(screen.getByText('20')).toBeDefined();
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

  it('shows the expired-package warning card while the registration card stays fully usable', () => {
    // Expired garage: the card turns red but nothing is a dead end —
    // check-outs always work, and check-in buttons stay visible (the
    // offline engine / server refuse check-ins with PACKAGE_EXPIRED).
    const expiredGarage = { ...mockGarage, packageEndsAt: Date.now() - 24 * 60 * 60 * 1000 };

    renderWithTheme(
      <GarageInputProvider>
      <GarageDashboardView
        garage={expiredGarage}
        closeKeyboard={vi.fn()}
        onLogout={vi.fn()}
        showToast={vi.fn()}
        showSubscribers={false}
        setShowSubscribers={vi.fn()}
      />
      </GarageInputProvider>
    );

    expect(screen.getByTestId('package-warning-indicator')).toBeInTheDocument();
    expect(screen.getByText('انتهت الباقة — جدّد للمتابعة')).toBeInTheDocument();
    // The registration card is still mounted and usable
    expect(screen.getByRole('textbox', { name: 'رقم لوحة السيارة' })).toBeInTheDocument();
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
