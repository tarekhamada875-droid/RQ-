import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMemoryNotebookStorage } from '../../offline/memoryStorage';
import { setNotebookForTests } from '../../offline/notebookInstance';
import type { NotebookStorage, NotebookSubscriber } from '../../offline/types';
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

vi.mock('../../services', () => ({
  garageService: { getGarageById: vi.fn() },
  garageDeletionService: {},
  delegateService: {},
  adminService: {},
  authService: {},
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
vi.mock('../../hooks/useSystemConfig', () => ({ useSystemConfig: () => ({ adminColor: '#16A34A' }) }));
vi.mock('./RegistrationCard', () => ({ RegistrationCard: () => null }));
vi.mock('./dashboard/GarageSubscriptionCard', () => ({ GarageSubscriptionCard: () => null }));
vi.mock('./dashboard/GarageDashboardHeaderAndDrawer', () => ({
  GarageDashboardHeaderAndDrawer: ({ onNavigateOverlay, expiringSubscribersCount }: any) => (
    <header>
      <output data-testid="expiring-subscriber-badge">{expiringSubscribersCount}</output>
      <button type="button" onClick={() => onNavigateOverlay('subscribers')}>Open subscribers</button>
    </header>
  ),
}));
vi.mock('./SubscribersView', () => ({
  SubscribersView: ({ onClose }: any) => (
    <section data-testid="subscribers-overlay">
      <button type="button" onClick={onClose}>Close subscribers</button>
    </section>
  ),
}));
vi.mock('./GarageReportsView', () => ({ GarageReportsView: () => null }));
vi.mock('../modals/AppearanceSettingsModal', () => ({ AppearanceSettingsModal: () => null }));
vi.mock('../modals/TermsAndConditionsModal', () => ({ TermsAndConditionsModal: () => null }));

import { GarageDashboardView } from './GarageDashboardView';

const makeGarage = (overrides: Record<string, unknown> = {}) => ({
  id: 'garage-listener-integration',
  name: 'Integration Garage',
  status: 'approved',
  hasMonthlySubscribers: true,
  isTrial: false,
  shimmerColor: '#ffffff',
  dailyCapacity: 50,
  carsInside: 0,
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

function subscriber(id: string, endDate: string): NotebookSubscriber {
  return {
    id,
    garageId: 'garage-listener-integration',
    plateNumber: id,
    plateNumberRaw: id,
    ownerName: id,
    phone: '01000000000',
    startDate: '2026-10-01',
    endDate,
    createdAt: 1,
  };
}

describe('GarageDashboardView local subscriber badge', () => {
  let storage: NotebookStorage;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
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
    vi.useRealTimers();
  });

  it('loads the local subscriber badge on demand and closes the overlay', async () => {
    await storage.replaceSubscribers([
      subscriber('expiring-subscriber', new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString()),
    ]);
    render(<DashboardHarness />);

    expect(screen.queryByTestId('subscribers-overlay')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open subscribers' }));

    expect(await screen.findByTestId('subscribers-overlay')).toBeTruthy();
    await waitFor(() => expect(screen.getByTestId('expiring-subscriber-badge')).toHaveTextContent('1'));

    fireEvent.click(screen.getByRole('button', { name: 'Close subscribers' }));
    expect(screen.queryByTestId('subscribers-overlay')).toBeNull();
  });

  it('counts only subscribers expiring today through three days from now', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-24T12:00:00.000Z'));
    await storage.replaceSubscribers([
      subscriber('expired-yesterday', '2026-10-23'),
      subscriber('expires-today', '2026-10-24'),
      subscriber('expires-in-three-days', '2026-10-27'),
      subscriber('expires-in-four-days', '2026-10-28'),
    ]);
    render(<DashboardHarness />);

    fireEvent.click(screen.getByRole('button', { name: 'Open subscribers' }));
    await waitFor(() => expect(screen.getByTestId('expiring-subscriber-badge')).toHaveTextContent('2'));
  });
});
