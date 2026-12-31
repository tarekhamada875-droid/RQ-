import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, vi } from 'vitest';
import type { Delegate } from '../types';
import { useGarageSync } from './useGarageSync';

export const makeDelegate = (overrides: { id: string; name: string }): Delegate => ({
  id: overrides.id,
  name: overrides.name,
  phone: '01000000000',
  pin: '12345',
  role: 'delegate',
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
});

const serviceMocks = vi.hoisted(() => ({
  getDashboardData: vi.fn(),
  getDashboardDataPage: vi.fn(),
  getAdminGaragesPage: vi.fn(),
  getAdminDelegatesPage: vi.fn(),
  getGarageById: vi.fn(),
  // Anti-regression spies: the sync hook must never restore recharge-request history reads.
  getAdminRechargeRequestsPage: vi.fn(),
  subscribeToActiveVehicles: vi.fn(),
  subscribeToGarage: vi.fn(),
  subscribeToPendingRechargeRequests: vi.fn()
}));
export const getServiceMocks = () => serviceMocks;

vi.mock('../services', () => ({
  garageService: serviceMocks,
  garageDeletionService: serviceMocks,
  delegateService: serviceMocks,
  adminService: serviceMocks,
  authService: serviceMocks,
}));

export const createBaseProps = () => ({
  isSessionReady: true,
  isAuthReady: true,
  user: { uid: 'delegate-user' },
  view: 'delegate_dashboard',
  garage: null,
  setGarage: vi.fn((valueOrUpdater: any) => {
    // Handle function updater (used by the stale-snapshot guard). Execute
    // the function with null (test initial state) and return the result so
    // toHaveBeenCalledWith assertions can match the resolved garage object.
    if (typeof valueOrUpdater === 'function') {
      return valueOrUpdater(null);
    }
    return valueOrUpdater;
  }),
  delegate: null,
  setDelegate: vi.fn(),
  selectedGarageForDetails: null,
  setSelectedGarageForDetails: vi.fn(),
  showToast: vi.fn()
});

export const dashboardResponse = (delegate: { id: string; name: string }) => ({
  delegate,
  garages: [],
  pagination: {
    createdGarages: { hasMore: false, nextCursor: null },
    referredGarages: { hasMore: false, nextCursor: null },
  }
});

beforeEach(() => {
  vi.useFakeTimers();
  serviceMocks.getDashboardData.mockReset();
  serviceMocks.getDashboardDataPage.mockReset();
  serviceMocks.getAdminGaragesPage.mockReset().mockResolvedValue({ garages: [], lastDoc: null, hasMore: false });
  serviceMocks.getAdminDelegatesPage.mockReset().mockResolvedValue({ delegates: [], lastDoc: null, hasMore: false });
  serviceMocks.getGarageById.mockReset().mockResolvedValue(null);
  serviceMocks.getAdminRechargeRequestsPage.mockReset().mockResolvedValue({ requests: [], lastDoc: null, hasMore: false });
  serviceMocks.subscribeToActiveVehicles.mockReset().mockReturnValue(() => {});
  serviceMocks.subscribeToGarage.mockReset().mockReturnValue(() => {});
  serviceMocks.subscribeToPendingRechargeRequests.mockReset().mockReturnValue(() => {});
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

export { useGarageSync };
