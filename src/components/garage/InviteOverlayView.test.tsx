/**
 * PR L — invite tab relocation tests.
 *
 * Verifies:
 * 1. The inline invite button is gone from the garage dashboard main view.
 * 2. The drawer item opens the invite overlay.
 * 3. The invite overlay renders the share button + visibility counts.
 */
import { cleanup, render, screen, fireEvent, waitFor } from '@testing-library/react';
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
  subscribeToSubscribers: vi.fn(() => () => {}),
  getLatestCreditGrantLog: vi.fn(() => () => {}),
  getReferrals: vi.fn(),
}));

vi.mock('../../services', () => ({
  garageService: serviceMocks,
  garageDeletionService: serviceMocks,
  vehicleService: serviceMocks,
  delegateService: serviceMocks,
  adminService: serviceMocks,
  authService: serviceMocks,
}));

vi.mock('../../services/inviteService', () => ({
  inviteService: {
    getReferrals: serviceMocks.getReferrals,
  },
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

// Mock the header/drawer with a button that triggers the invite overlay.
vi.mock('./dashboard/GarageDashboardHeaderAndDrawer', () => ({
  GarageDashboardHeaderAndDrawer: ({ onNavigateOverlay }: any) => (
    <header>
      <button type="button" onClick={() => onNavigateOverlay('invite')}>Open invite</button>
    </header>
  ),
}));

vi.mock('./SubscribersView', () => ({
  SubscribersView: () => null,
}));
vi.mock('./CreditGrantHistoryView', () => ({
  CreditGrantHistoryView: () => null,
}));
vi.mock('./modals/CreditGrantNotificationModal', () => ({ CreditGrantNotificationModal: () => null }));
vi.mock('./GarageReportsView', () => ({ GarageReportsView: () => null }));
vi.mock('../modals/AppearanceSettingsModal', () => ({ AppearanceSettingsModal: () => null }));
vi.mock('../modals/TermsAndConditionsModal', () => ({ TermsAndConditionsModal: () => null }));

import { GarageDashboardView } from './GarageDashboardView';

const makeGarage = (overrides: Record<string, unknown> = {}): any => ({
  id: 'garage-invite-test',
  name: 'Test Garage',
  phone: '01000000000',
  status: 'approved',
  hasMonthlySubscribers: false,
  isTrial: false,
  shimmerColor: '#ffffff',
  dailyCapacity: 50,
  carsInside: 0,
  credits: 100,
  billingModel: 'prepaid_credits',
  hourlyRate: 10,
  overnightRate: 40,
  createdAt: new Date(),
  ...overrides,
});

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  // Default mock: zero invites (honest empty state)
  serviceMocks.getReferrals.mockResolvedValue({
    success: true,
    invitedCount: 0,
    waitingFirstPurchase: 0,
  });
});

afterEach(() => {
  cleanup();
});

describe('PR L — invite tab relocation', () => {
  it('does NOT render the inline InviteShareButton on the dashboard main view', () => {
    render(
      <GarageInputProvider>
        <GarageDashboardView
          garage={makeGarage()}
          closeKeyboard={vi.fn()}
          onLogout={vi.fn()}
          showToast={vi.fn()}
          showSubscribers={false}
          setShowSubscribers={vi.fn()}
        />
      </GarageInputProvider>
    );

    // The inline button had the text "دعوة صاحب جراج" on the main view.
    // It should NOT be on the main view anymore — it's in the overlay now.
    // The drawer is mocked, so the only place "دعوة صاحب جراج" could appear
    // is in the invite overlay (which is not open yet).
    expect(screen.queryByText('دعوة صاحب جراج')).toBeNull();
  });

  it('opens the invite overlay when the drawer item is clicked', async () => {
    render(
      <GarageInputProvider>
        <GarageDashboardView
          garage={makeGarage()}
          closeKeyboard={vi.fn()}
          onLogout={vi.fn()}
          showToast={vi.fn()}
          showSubscribers={false}
          setShowSubscribers={vi.fn()}
        />
      </GarageInputProvider>
    );

    // Click the drawer item (mocked as "Open invite")
    fireEvent.click(screen.getByText('Open invite'));

    // The invite overlay title should appear (it's an h1, while the share
    // button also says "دعوة صاحب جراج" — query the h1 specifically).
    const overlayTitle = screen.getByRole('heading', { name: 'دعوة صاحب جراج' });
    expect(overlayTitle).toBeTruthy();

    // The explanation line should appear
    expect(screen.getByText(/شارك رابط التطبيق مع أصحاب الجراجات/)).toBeTruthy();
  });

  it('renders the sender visibility counts from the referral endpoint', async () => {
    serviceMocks.getReferrals.mockResolvedValue({
      success: true,
      invitedCount: 3,
      waitingFirstPurchase: 1,
    });

    render(
      <GarageInputProvider>
        <GarageDashboardView
          garage={makeGarage()}
          closeKeyboard={vi.fn()}
          onLogout={vi.fn()}
          showToast={vi.fn()}
          showSubscribers={false}
          setShowSubscribers={vi.fn()}
        />
      </GarageInputProvider>
    );

    fireEvent.click(screen.getByText('Open invite'));

    // Wait for the visibility counts to load
    await waitFor(() => {
      expect(screen.getByText(/دعواتك:/)).toBeTruthy();
    });
    expect(screen.getByText(/دعواتك:/).textContent).toContain('3');
    expect(screen.getByText(/في انتظار أول شحن:/).textContent).toContain('1');
  });

  it('renders an honest empty state when there are zero invites', async () => {
    serviceMocks.getReferrals.mockResolvedValue({
      success: true,
      invitedCount: 0,
      waitingFirstPurchase: 0,
    });

    render(
      <GarageInputProvider>
        <GarageDashboardView
          garage={makeGarage()}
          closeKeyboard={vi.fn()}
          onLogout={vi.fn()}
          showToast={vi.fn()}
          showSubscribers={false}
          setShowSubscribers={vi.fn()}
        />
      </GarageInputProvider>
    );

    fireEvent.click(screen.getByText('Open invite'));

    await waitFor(() => {
      expect(screen.getByText(/دعواتك:/)).toBeTruthy();
    });
    expect(screen.getByText(/دعواتك:/).textContent).toContain('0');
  });
});
