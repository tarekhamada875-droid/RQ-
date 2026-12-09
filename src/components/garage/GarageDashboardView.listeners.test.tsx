import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GarageInputProvider } from '../../hooks/garageInput';

vi.mock('../../hooks/vehicleOpsContext', () => ({
  VehicleOpsProvider: ({ children }: any) => children,
  useVehicleOps: () => ({
    setSelectedVehicle: vi.fn(),
    handleCheckIn: vi.fn(),
    isLoading: false,
  }),
}));

vi.mock('../../hooks/garageDataContext', () => ({
  GarageDataProvider: ({ children }: any) => children,
  useGarageData: () => ({ garageLiveStatus: 'live' }),
}));

const serviceMocks = vi.hoisted(() => ({
  subscribeToSubscribers: vi.fn(),
  getLatestCreditGrantLog: vi.fn(),
}));

vi.mock('../../services', () => ({
  garageService: serviceMocks,
  garageDeletionService: serviceMocks,
  vehicleService: serviceMocks,
  delegateService: serviceMocks,
  adminService: serviceMocks,
  authService: serviceMocks,
}));
vi.mock('../../services/deviceSession', () => ({
  getDeviceSessionUser: () => ({ uid: 'garage-owner-test' }),
  getStoredSessionToken: () => 'test-session-token',
  ensureDeviceSession: async () => ({ uid: 'garage-owner-test' }),
  setRoleSessionToken: vi.fn(),
  clearDeviceSession: vi.fn(),
}));
vi.mock('../../utils/ThemeContext', () => ({ useTheme: () => ({ theme: 'light' }) }));
vi.mock('../../utils/sounds', () => ({ soundManager: { play: vi.fn() } }));
vi.mock('../../hooks/useSystemConfig', () => ({ useSystemConfig: () => ({ adminColor: '#FF7000', paymentWalletNumber: '' }) }));
vi.mock('../ui/FlipNumber', () => ({ FlipNumber: () => null }));
vi.mock('./RegistrationCard', () => ({ RegistrationCard: () => null }));
vi.mock('./SmartActionPrompt', () => ({ SmartActionPrompt: () => null }));
vi.mock('./dashboard/GarageSubscriptionCard', () => ({ GarageSubscriptionCard: () => null }));
vi.mock('./dashboard/GarageDashboardHeaderAndDrawer', () => ({
  GarageDashboardHeaderAndDrawer: ({ onNavigateOverlay, expiringSubscribersCount, hasNewCreditGrant }: any) => (
    <header>
      <output data-testid="expiring-subscriber-badge">{expiringSubscribersCount}</output>
      <output data-testid="recharge-badge">{String(hasNewCreditGrant)}</output>
      <button type="button" onClick={() => onNavigateOverlay('subscribers')}>Open subscribers</button>
      <button type="button" onClick={() => onNavigateOverlay('history')}>Open recharge history</button>
    </header>
  ),
}));
vi.mock('./SubscribersView', () => ({
  SubscribersView: ({ subscriberPage, onClose }: any) => (
    <section data-testid="subscribers-overlay">
      <output data-testid="overlay-subscriber-ids">{subscriberPage.subscribers.map((subscriber: any) => subscriber.id).join(',')}</output>
      <button type="button" onClick={onClose}>Close subscribers</button>
    </section>
  ),
}));
vi.mock('./CreditGrantHistoryView', () => ({
  CreditGrantHistoryView: ({ onClose }: any) => (
    <section data-testid="credit-grant-history-overlay">
      <button type="button" onClick={onClose}>Close history</button>
    </section>
  ),
}));
vi.mock('./modals/CreditGrantNotificationModal', () => ({ CreditGrantNotificationModal: () => null }));
vi.mock('./GarageReportsView', () => ({ GarageReportsView: () => null }));
vi.mock('../modals/AppearanceSettingsModal', () => ({ AppearanceSettingsModal: () => null }));
vi.mock('../modals/TermsAndConditionsModal', () => ({ TermsAndConditionsModal: () => null }));

import { GarageDashboardView } from './GarageDashboardView';

interface ActiveListener<T> {
  callback: T;
  limit?: number;
  active: boolean;
  unsubscribe: ReturnType<typeof vi.fn>;
}

type SubscriberCallback = (subscribers: any[], page: any) => void;

let subscriberListeners: ActiveListener<SubscriberCallback>[];

const activeCount = <T,>(listeners: ActiveListener<T>[]) => listeners.filter(({ active }) => active).length;

const makeGarage = (overrides: Record<string, unknown> = {}) => ({
  id: 'garage-listener-integration',
  name: 'Integration Garage',
  status: 'approved',
  hasMonthlySubscribers: true,
  isTrial: false,
  shimmerColor: '#ffffff',
  dailyCapacity: 50,
  carsInside: 0,
  credits: 500,
  billingModel: 'prepaid_credits',
  ...overrides,
});

const DashboardHarness = ({ garage = makeGarage() }: { garage?: any }) => {
  const [showSubscribers, setShowSubscribers] = useState(false);
  return (
    <GarageInputProvider>
    <GarageDashboardView
      garage={garage}
      closeKeyboard={vi.fn()}
      onLogout={vi.fn()}
      showToast={vi.fn()}
      showSubscribers={showSubscribers}
      setShowSubscribers={setShowSubscribers}
    />
    </GarageInputProvider>
  );
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  subscriberListeners = [];
  serviceMocks.subscribeToSubscribers.mockImplementation((_garageId, callback) => {
    const unsubscribe = vi.fn();
    const listener = { callback, active: true, unsubscribe };
    unsubscribe.mockImplementation(() => { listener.active = false; });
    subscriberListeners.push(listener);
    return unsubscribe;
  });
  serviceMocks.getLatestCreditGrantLog.mockResolvedValue(null);
  Object.defineProperty(globalThis, 'IntersectionObserver', {
    configurable: true,
    value: class {
      observe() {}
      disconnect() {}
      unobserve() {}
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('GarageDashboardView listeners (badge reads garage.lastCreditGrantAt; history page fetches its own ledger)', () => {
  it('subscriber listener starts on demand when the subscribers view opens and tears down on close', async () => {
    const { unmount } = render(<DashboardHarness />);

    // No listener at all while the overlays are closed — the badge reads
    // garage.lastCreditGrantAt via the existing garage-doc subscription and
    // the credit-grant history page fetches its own ledger over the Worker
    // API (single data source, no duplicate activity-log listener).
    expect(subscriberListeners).toHaveLength(0);

    // Open subscribers overlay — starts the on-demand subscriber listener.
    fireEvent.click(screen.getByRole('button', { name: 'Open subscribers' }));
    await waitFor(() => expect(subscriberListeners).toHaveLength(1));
    expect(activeCount(subscriberListeners)).toBe(1);

    // Push subscriber data via the listener callback.
    const subscriber = {
      id: 'expiring-subscriber',
      ownerName: 'Soon Expiring',
      endDate: new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString(),
    };
    act(() => {
      subscriberListeners[0].callback([subscriber], { lastDoc: { id: 'cursor-50' }, hasMore: true });
    });
    expect(screen.getByTestId('overlay-subscriber-ids')).toHaveTextContent('expiring-subscriber');
    expect(screen.getByTestId('expiring-subscriber-badge')).toHaveTextContent('1');
    expect(serviceMocks.subscribeToSubscribers).toHaveBeenCalledTimes(1);

    // Close subscribers overlay — listener tears down but data stays.
    fireEvent.click(screen.getByRole('button', { name: 'Close subscribers' }));
    expect(activeCount(subscriberListeners)).toBe(0);
    expect(serviceMocks.subscribeToSubscribers).toHaveBeenCalledTimes(1);

    // Open the credit-grant history overlay — no listener starts; the page
    // reads the credit ledger over the Worker API instead.
    fireEvent.click(screen.getByRole('button', { name: 'Open recharge history' }));
    expect(screen.getByTestId('credit-grant-history-overlay')).toBeTruthy();
    expect(serviceMocks.subscribeToSubscribers).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Close history' }));

    unmount();
    expect(activeCount(subscriberListeners)).toBe(0);
  });

  it('counts only subscribers expiring today through three days from now using the Cairo business day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-10-24T12:00:00.000Z'));
      render(<DashboardHarness />);

      // Subscriber listener only starts when the subscribers view is opened
      // (on-demand change 2026-11-15).
      fireEvent.click(screen.getByRole('button', { name: 'Open subscribers' }));
      await waitFor(() => expect(subscriberListeners).toHaveLength(1));
      act(() => subscriberListeners[0].callback([
        { id: 'expired-yesterday', endDate: '2026-10-23' },
        { id: 'expires-today', endDate: '2026-10-24' },
        { id: 'expires-in-three-days', endDate: '2026-10-27' },
        { id: 'expires-in-four-days', endDate: '2026-10-28' },
      ], { lastDoc: null, hasMore: false }));

      expect(screen.getByTestId('expiring-subscriber-badge')).toHaveTextContent('2');
    } finally {
      vi.useRealTimers();
    }
  });

  it('fires the badge when garage.lastCreditGrantAt is recent and unacknowledged, fetches log details on-demand, and expires after 15 minutes', async () => {
    vi.useFakeTimers();
    try {
      // Grant happened 5 minutes ago — well inside the 15-minute window,
      // so advancing 60 seconds later must NOT dismiss the badge.
      const grantTime = new Date('2026-10-19T12:00:00.000Z');
      const initialNow = new Date('2026-10-19T12:05:00.000Z');
      vi.setSystemTime(initialNow);

      // Badge trigger: garage doc carries lastCreditGrantAt (server-stamped).
      const garage = makeGarage({ lastCreditGrantAt: grantTime });
      const recharge = {
        id: 'expiring-recharge',
        garageId: garage.id,
        actionType: 'credit_grant',
        timestamp: grantTime,
        amount: 100,
        details: { packageName: 'Expiring package' },
      };
      // On-demand fetch returns the latest credit-grant activity_log doc.
      serviceMocks.getLatestCreditGrantLog.mockResolvedValue(recharge);

      render(<DashboardHarness garage={garage} />);

      // The badge fires synchronously off lastCreditGrantAt comparison (effect
      // runs on mount; no waitFor needed since the state is set during
      // the initial render's effect flush).
      expect(screen.getByTestId('recharge-badge')).toHaveTextContent('true');

      // Drain the on-demand log-detail fetch microtask queue and assert it
      // fired exactly once with the correct garageId. Wrapped in act() so
      // the resulting state update (setLatestRechargeLog) is flushed
      // synchronously instead of leaking into the next assertion.
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(serviceMocks.getLatestCreditGrantLog).toHaveBeenCalledTimes(1);
      expect(serviceMocks.getLatestCreditGrantLog).toHaveBeenCalledWith(garage.id);

      // Advance 60 seconds — still within the 15-minute window (5+1=6min),
      // badge stays on.
      act(() => vi.advanceTimersByTime(60 * 1000));
      expect(screen.getByTestId('recharge-badge')).toHaveTextContent('true');

      // Advance past the remaining ~9 minutes (to 15:00 total) — badge
      // auto-clears via the expiry timer.
      act(() => vi.advanceTimersByTime(10 * 60 * 1000));
      expect(screen.getByTestId('recharge-badge')).toHaveTextContent('false');
    } finally {
      vi.useRealTimers();
    }
  });
});
