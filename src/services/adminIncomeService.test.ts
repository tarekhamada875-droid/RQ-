import { afterEach, describe, expect, it, vi } from 'vitest';
import { apiCall } from '../api/apiCall';
import { adminIncomeService } from './adminIncomeService';

vi.mock('../api/apiCall', () => ({ apiCall: vi.fn() }));

describe('adminIncomeService response contracts', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('maps the Worker direct summary payload', async () => {
    vi.mocked(apiCall).mockResolvedValueOnce({ success: true, totalIncomeEgp: 900 } as never);

    await expect(adminIncomeService.getIncomeSummary()).resolves.toEqual({ totalIncomeEgp: 900 });
  });

  it('maps the Worker direct history payload and cursor', async () => {
    vi.mocked(apiCall).mockResolvedValueOnce({
      success: true,
      rows: [{ id: 'sale-1', paymentAmountEgp: 450 }],
      hasMore: true,
      nextCursor: 'cursor-1',
    } as never);

    await expect(adminIncomeService.getIncomeHistoryPage()).resolves.toEqual({
      rows: [{ id: 'sale-1', paymentAmountEgp: 450 }],
      hasMore: true,
      nextCursor: 'cursor-1',
    });
  });

  it('defaults a missing history cursor for legacy payloads', async () => {
    vi.mocked(apiCall).mockResolvedValueOnce({ success: true, rows: [], hasMore: false } as never);

    await expect(adminIncomeService.getIncomeHistoryPage()).resolves.toEqual({
      rows: [],
      hasMore: false,
      nextCursor: null,
    });
  });

  it('rejects a malformed summary instead of showing a zero total', async () => {
    vi.mocked(apiCall).mockResolvedValueOnce({ success: true } as never);

    await expect(adminIncomeService.getIncomeSummary()).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });

  it('rejects a malformed history instead of showing an empty successful page', async () => {
    vi.mocked(apiCall).mockResolvedValueOnce({ success: true } as never);

    await expect(adminIncomeService.getIncomeHistoryPage()).rejects.toMatchObject({
      code: 'INVALID_RESPONSE',
    });
  });
});
