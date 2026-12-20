import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';

import { GarageReportsView } from './GarageReportsView';
import { createMemoryNotebookStorage } from '../../offline/memoryStorage';
import { setNotebookForTests } from '../../offline/notebookInstance';

const makeGarage = () => ({
  id: 'garage-monthly-test',
  name: 'Test Garage',
  status: 'approved',
}) as any;

describe('GarageReportsView monthly revenue card', () => {
  beforeEach(async () => {
    // The monthly card reads the phone's notebook history (phase 5 sweep):
    // 12 paid exit days inside the last 30 days totaling 43975 EGP.
    const storage = createMemoryNotebookStorage();
    const now = Date.now();
    for (let day = 0; day < 12; day += 1) {
      await storage.putCar({
        id: `car-${day}`,
        plateNumber: `س ${day}`,
        plateNumberRaw: `س${day}`,
        type: 'hourly',
        status: 'outside',
        isSubscriber: false,
        entryTime: now - (day + 2) * 24 * 60 * 60 * 1000,
        exitTime: now - day * 24 * 60 * 60 * 1000 - 60 * 60 * 1000,
        totalCost: day === 0 ? 8 : 3997,
        enteredByUid: 'test-uid',
        enteredByEntityId: 'garage-monthly-test',
        enteredByRole: 'garage',
        enteredByName: 'Garage',
      });
    }
    setNotebookForTests(storage);
  });

  it('shows the total with no icon and no redundant coverage note', async () => {
    const { container } = render(
      <GarageReportsView garage={makeGarage()} onClose={vi.fn()} />
    );

    // One page, both reports: the daily and monthly sections render
    // together — no chooser cards, no separate subpages to tap into.
    expect(screen.getByText('تقرير اليوم')).toBeTruthy();
    expect(screen.getByText('تقرير شهري')).toBeTruthy();

    // The label and the big Arabic-Indic number stay.
    await waitFor(() => expect(screen.getByText('٤٣٩٧٥')).toBeTruthy());
    expect(screen.getByText('إجمالي الإيرادات — آخر ٣٠ يوم')).toBeTruthy();
    // Both reports on the one page show their currency label.
    expect(screen.getAllByText('ج.م')).toHaveLength(2);

    expect(screen.queryByText(/بيانات من/)).toBeNull();

    // The monthly total itself carries no icon (the daily revenue tile has
    // its own TrendingUp icon — that one is expected).
    const monthlySection = container.querySelector('section[aria-label="تقرير شهري"]') as HTMLElement;
    expect(monthlySection).toBeTruthy();
    expect(monthlySection.querySelector('.lucide-trending-up')).toBeNull();
  });
});
