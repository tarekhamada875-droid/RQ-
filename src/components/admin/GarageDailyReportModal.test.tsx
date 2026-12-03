/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

/**
 * Tests for the owner-redesigned daily report modal (2026-11-22):
 *  - the day list shows ONLY days that have operations (no full calendar);
 *  - the list lives behind ONE select-style button, inside a capped
 *    scrollable panel (owner fix: the always-visible list filled the screen
 *    and could not scroll);
 *  - a day with ≤ 200 ops downloads directly;
 *  - a day with > 200 ops offers "latest 200" vs "ALL" before fetching;
 *  - "ALL" fetches the whole day through the Worker-backed service.
 *
 * The modal talks to adminDailyReportService (BFF); Firestore is mocked at
 * that service boundary — no date math duplicated here.
 */

const serviceMocks = vi.hoisted(() => ({
  getMonthDayCounts: vi.fn(),
  getDayLogs: vi.fn(),
  showToast: vi.fn(),
}));

vi.mock('../../services/adminDailyReportService', () => ({
  adminDailyReportService: serviceMocks,
}));

vi.mock('../../hooks/toast', () => ({
  useToast: () => ({ showToast: serviceMocks.showToast }),
}));

import { GarageDailyReportModal } from './GarageDailyReportModal';

// The component reads the real clock for "today" (initial month, future-day
// clamp). Fake ONLY Date — timers/promises stay real so the async mocks work.
const FIXED_NOW = new Date('2026-11-15T10:00:00.000Z');

function makeLogs(dateId: string, count: number): Array<Record<string, unknown>> {
  const startMs = new Date(`${dateId}T00:00:00.000+02:00`).getTime();
  return Array.from({ length: count }, (_, i) => ({
    id: `${dateId}-log-${String(i).padStart(3, '0')}`,
    garageId: 'g1',
    timestamp: new Date(startMs + (count - i) * 1000),
    actionType: 'check_in',
    plateNumber: `abc ${i}`,
    staffName: 'موظف',
    amount: 5,
  }));
}

const garageStub = (id: string) => ({
  id,
  name: 'جراج الشع11',
  createdAt: '2026-10-01T00:00:00.000Z',
}) as any;

function renderModal(id: string) {
  return render(<GarageDailyReportModal garage={garageStub(id)} onClose={vi.fn()} />);
}

describe('GarageDailyReportModal — active-days list', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FIXED_NOW);

    vi.stubGlobal('URL', Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:mock'),
      revokeObjectURL: vi.fn(),
    }));
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('lists only the days that have operations, newest first, with their counts', async () => {
    serviceMocks.getMonthDayCounts.mockResolvedValue({
      '2026-11-03': 3,
      '2026-11-10': 45,
      '2026-11-14': 348,
    });

    renderModal('g-list');

    // The day list lives behind one select-style button (dropdown design).
    fireEvent.click(await screen.findByRole('button', { name: 'اختر يوماً' }));

    // Zero-operation days (e.g. Nov 7) never appear; the three active ones do.
    const rows = await screen.findAllByRole('listitem');
    await waitFor(() => expect(rows).toHaveLength(3));
    expect(screen.getByText('٣ عمليات')).toBeInTheDocument();       // Nov 3
    expect(screen.getByText('٤٥ عملية')).toBeInTheDocument();       // Nov 10
    expect(screen.getByText('٣٤٨ عملية')).toBeInTheDocument();      // Nov 14
    // Newest first: the 348-op day (Nov 14) is the first row.
    expect(rows[0]).toHaveTextContent('٣٤٨ عملية');

    // The month counts come from ONE Worker call carrying every countable day.
    expect(serviceMocks.getMonthDayCounts).toHaveBeenCalledOnce();
    const [garageId, dateIds] = serviceMocks.getMonthDayCounts.mock.calls[0];
    expect(garageId).toBe('g-list');
    expect(dateIds).toContain('2026-11-03');
    // Today (Nov 15 under the fake clock) is counted; future days are not.
    expect(dateIds).toContain('2026-11-15');
    expect(dateIds).not.toContain('2026-11-16');
  });

  it('shows an empty state when the month has no operations at all', async () => {
    serviceMocks.getMonthDayCounts.mockResolvedValue({});
    renderModal('g-empty');
    expect(await screen.findByText('لا توجد عمليات في هذا الشهر')).toBeInTheDocument();
  });

  it('downloads directly (latest mode) when tapping a day with ≤ 200 operations', async () => {
    serviceMocks.getMonthDayCounts.mockResolvedValue({ '2026-11-10': 45 });
    serviceMocks.getDayLogs.mockResolvedValue(makeLogs('2026-11-10', 45));
    renderModal('g-small');

    fireEvent.click(await screen.findByRole('button', { name: 'اختر يوماً' }));
    fireEvent.click(await screen.findByRole('listitem'));

    await waitFor(() => expect(serviceMocks.showToast).toHaveBeenCalled());
    expect(serviceMocks.showToast).toHaveBeenCalledWith(expect.stringContaining('سجل'), 'success');
    // Single fetch through the service, in latest mode.
    expect(serviceMocks.getDayLogs).toHaveBeenCalledOnce();
    expect(serviceMocks.getDayLogs).toHaveBeenCalledWith('g-small', '2026-11-10', 'latest');
  });

  it('offers latest-200 vs ALL for a day with more than 200 operations', async () => {
    serviceMocks.getMonthDayCounts.mockResolvedValue({ '2026-11-14': 348 });
    serviceMocks.getDayLogs.mockResolvedValue(makeLogs('2026-11-14', 200));
    renderModal('g-choice');

    fireEvent.click(await screen.findByRole('button', { name: 'اختر يوماً' }));
    fireEvent.click(await screen.findByRole('listitem'));

    // Nothing fetched while the choice is open.
    expect(serviceMocks.getDayLogs).not.toHaveBeenCalled();
    expect(await screen.findByText(/هذا اليوم فيه ٣٤٨ عملية/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'تحميل آخر ٢٠٠ عملية فقط' }));

    await waitFor(() => expect(serviceMocks.showToast).toHaveBeenCalled());
    expect(serviceMocks.getDayLogs).toHaveBeenCalledOnce();
    expect(serviceMocks.getDayLogs).toHaveBeenCalledWith('g-choice', '2026-11-14', 'latest');
  });

  it('downloads every operation (all mode) when the admin picks ALL', async () => {
    serviceMocks.getMonthDayCounts.mockResolvedValue({ '2026-11-14': 600 });
    serviceMocks.getDayLogs.mockResolvedValue(makeLogs('2026-11-14', 600));
    renderModal('g-all');

    fireEvent.click(await screen.findByRole('button', { name: 'اختر يوماً' }));
    fireEvent.click(await screen.findByRole('listitem'));
    fireEvent.click(await screen.findByRole('button', { name: 'تحميل كل العمليات (٦٠٠)' }));

    await waitFor(() => expect(serviceMocks.showToast).toHaveBeenCalled());
    // One service call in 'all' mode; the cursor-page walk happens inside the
    // service and is covered by the service + Worker route tests.
    expect(serviceMocks.getDayLogs).toHaveBeenCalledOnce();
    expect(serviceMocks.getDayLogs).toHaveBeenCalledWith('g-all', '2026-11-14', 'all');
    expect(serviceMocks.showToast).toHaveBeenCalledWith(expect.stringContaining('600'), 'success');
  });
});
