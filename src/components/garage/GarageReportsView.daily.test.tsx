import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { GarageReportsView } from './GarageReportsView';
import { setNotebookForTests } from '../../offline/notebookInstance';

const garage = {
  id: 'garage-daily-test',
  name: 'Test Garage',
  status: 'approved'
} as any;

describe('GarageReportsView daily loading', () => {
  it('shows a retryable error instead of permanent loading placeholders when the notebook read fails', async () => {
    setNotebookForTests({
      getGarageProfile: vi.fn().mockRejectedValue(new Error('daily read failed')),
      listCars: vi.fn().mockRejectedValue(new Error('monthly read failed'))
    } as any);

    render(<GarageReportsView garage={garage} onClose={vi.fn()} />);

    expect(await screen.findByText('مش قادرين نحمّل تقرير اليوم.', {}, { timeout: 2000 })).toBeInTheDocument();
    expect(screen.queryByLabelText('بيتحمل التقرير')).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'حاول تاني' }).length).toBeGreaterThan(0);
  });

  it('retries the daily notebook read and recovers', async () => {
    const getGarageProfile = vi.fn()
      .mockRejectedValueOnce(new Error('temporary read failure'))
      .mockResolvedValue({
        exists: true as const,
        isDeleting: false,
        isLocked: false,
        isSuspended: false,
        hourlyRate: 0,
        overnightRate: 0,
        lastTransactionDate: null,
        totalRevenue: 0,
        totalVehiclesOut: 0,
        packageEndsAt: null,
        subscribersSyncedAt: null
      });
    setNotebookForTests({
      getGarageProfile,
      listCars: vi.fn().mockResolvedValue([])
    } as any);

    render(<GarageReportsView garage={garage} onClose={vi.fn()} />);
    expect(await screen.findByText('مش قادرين نحمّل تقرير اليوم.')).toBeInTheDocument();

    const dailySection = screen.getByRole('region', { name: 'تقرير اليوم' });
    fireEvent.click(within(dailySection).getByRole('button', { name: 'حاول تاني' }));

    await waitFor(() => expect(within(dailySection).getByText('إيرادات اليوم')).toBeInTheDocument());
    expect(getGarageProfile).toHaveBeenCalledTimes(2);
  });
});
