/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

// PR B (wiring audit): the three garage-details mutations (rates save,
// service-lock toggle, monthly-subscribers toggle) used to fail silently —
// the error went to console.error only and the screen looked untouched, so
// the admin could believe a change was saved when it was not.
// Contract: every one of them surfaces its failure through showToast,
// and a successful mutation stays quiet (success is visible in the UI).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { useAdminGarageDetailsActions } from './useAdminGarageDetailsActions';
import { garageService } from '../services';
import type { Garage } from '../types';

vi.mock('../services', () => {
  const svc = {
    updateGarage: vi.fn(),
    isPinTaken: vi.fn().mockResolvedValue({ taken: false }),
  };
  return {
    garageService: svc,
    garageDeletionService: svc,
    vehicleService: svc,
    delegateService: svc,
    adminService: svc,
    authService: svc,
  };
});

// No lastRateChangeDate on purpose: the 30-day rate lock stays open, so
// handleSaveRates is allowed to run.
const mockGarage = {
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
} as unknown as Garage;

const setup = () => {
  const showToast = vi.fn();
  const hook = renderHook(() =>
    useAdminGarageDetailsActions({
      garage: mockGarage,
      setSelectedGarageForDetails: vi.fn(),
      isLoading: false,
      setIsLoading: vi.fn(),
      showToast,
    }),
  );
  return { showToast, ...hook.result.current };
};

describe('garage-details mutations surface their failures (PR B)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(garageService.updateGarage).mockRejectedValue(new Error('server down'));
  });

  it('a failed rates save shows an error toast', async () => {
    const { showToast, handleSaveRates } = setup();
    await act(async () => { await handleSaveRates(); });
    expect(garageService.updateGarage).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('تعذّر حفظ الأسعار. حاول مرة أخرى.', 'error');
  });

  it('a failed service-lock toggle shows an error toast', async () => {
    const { showToast, handleToggleLock } = setup();
    await act(async () => { await handleToggleLock(); });
    expect(garageService.updateGarage).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('تعذّر تغيير حالة الإغلاق. حاول مرة أخرى.', 'error');
  });

  it('a failed monthly-subscribers toggle shows an error toast', async () => {
    const { showToast, handleToggleMonthlySubscribers } = setup();
    await act(async () => { await handleToggleMonthlySubscribers(); });
    expect(garageService.updateGarage).toHaveBeenCalledTimes(1);
    expect(showToast).toHaveBeenCalledWith('تعذّر تحديث حالة الاشتراك الشهري. حاول مرة أخرى.', 'error');
  });

  it('a successful mutation still stays quiet (no toast)', async () => {
    vi.mocked(garageService.updateGarage).mockResolvedValueOnce(undefined);
    const { showToast, handleToggleLock } = setup();
    await act(async () => { await handleToggleLock(); });
    expect(showToast).not.toHaveBeenCalled();
  });
});
