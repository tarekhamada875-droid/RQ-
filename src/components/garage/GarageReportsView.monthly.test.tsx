import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';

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
        chipSeq: null,
      });
    }
    setNotebookForTests(storage);
  });

  it('shows the total with no icon and no redundant coverage note', async () => {
    const { container } = render(
      <GarageReportsView garage={makeGarage()} onClose={vi.fn()} />
    );

    // Enter the monthly report from the chooser.
    fireEvent.click(screen.getByText('تقرير شهري'));

    // The label and the big Arabic-Indic number stay.
    await waitFor(() => expect(screen.getByText('٤٣٩٧٥')).toBeTruthy());
    expect(screen.getByText('إجمالي الإيرادات — آخر ٣٠ يوم')).toBeTruthy();
    expect(screen.getByText('ج.م')).toBeTruthy();

    // Owner decision: the redundant "بيانات من … يوم خلال آخر ٣٠ يوم" note is gone.
    expect(screen.queryByText(/بيانات من/)).toBeNull();

    // Owner decision: the decorative TrendingUp icon is gone from the monthly card.
    expect(container.querySelector('.lucide-trending-up')).toBeNull();
  });
});
