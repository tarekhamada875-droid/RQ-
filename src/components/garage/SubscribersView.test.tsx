import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryNotebookStorage } from '../../offline/memoryStorage';
import { setNotebookForTests } from '../../offline/notebookInstance';
import type { NotebookStorage, NotebookSubscriber } from '../../offline/types';

vi.mock('../ui/EgyptianPlate', () => ({ EgyptianPlate: ({ plateNumber }: { plateNumber: string }) => <span>{plateNumber}</span> }));
vi.mock('./SubscriberModals', () => ({
  SubscriberModals: ({ editingSubscriber, subscriberToDelete }: any) => (
    <output data-testid="subscriber-modal-state">
      {editingSubscriber?.id ?? ''}|{subscriberToDelete ?? ''}
    </output>
  )
}));

import { SubscribersView } from './SubscribersView';

const makeSubscriber = (index: number, ownerName = `Subscriber ${index}`): NotebookSubscriber => ({
  id: `subscriber-${index}`,
  plateNumber: `Plate ${index}`,
  plateNumberRaw: `Plate${index}`,
  ownerName,
  phone: `0100000${index}`,
  startDate: '2026-10-01',
  endDate: '2026-11-01',
  createdAt: 1_700_000_000_000 - index,
});

const makeGarage = (id = 'garage-subscriber-page-test') => ({
  id,
  name: 'Test Garage',
  status: 'approved',
}) as any;

describe('SubscribersView local notebook list', () => {
  let storage: NotebookStorage;

  beforeEach(async () => {
    storage = createMemoryNotebookStorage();
    setNotebookForTests(storage);
    await storage.replaceSubscribers(Array.from({ length: 50 }, (_, index) => makeSubscriber(index)));
  });

  it('loads every local subscriber and includes them in search without pagination', async () => {
    render(<SubscribersView garage={makeGarage()} onClose={vi.fn()} showToast={vi.fn()} />);

    expect(await screen.findByText('Subscriber 0')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'تحميل 50 مشتركاً أقدم' })).toBeNull();

    const search = screen.getByPlaceholderText('بحث باللوحة أو الاسم أو رقم الهاتف...');
    fireEvent.change(search, { target: { value: 'Subscriber 49' } });
    fireEvent.blur(search);
    await waitFor(() => expect(screen.queryByText('Subscriber 0')).toBeNull());
    expect(screen.getByText('Subscriber 49')).toBeTruthy();
  });

  it('gives subscriber search an accessible label', async () => {
    render(<SubscribersView garage={makeGarage('garage-subscriber-search-label-test')} onClose={vi.fn()} showToast={vi.fn()} />);

    const search = screen.getByRole('textbox', { name: 'البحث عن مشترك باللوحة أو الاسم أو رقم الهاتف' });
    expect(search).toHaveAccessibleName('البحث عن مشترك باللوحة أو الاسم أو رقم الهاتف');
  });

  it('names edit/delete actions per subscriber and selects the intended row without deleting data', async () => {
    await storage.replaceSubscribers([makeSubscriber(7, 'Amina Hassan')]);
    render(<SubscribersView garage={makeGarage()} onClose={vi.fn()} showToast={vi.fn()} />);

    expect(await screen.findByText('Amina Hassan')).toBeTruthy();
    screen.getAllByRole('button').forEach((button) => expect(button).toHaveAccessibleName());

    fireEvent.click(screen.getByRole('button', { name: 'تعديل بيانات المشترك Amina Hassan' }));
    expect(screen.getByTestId('subscriber-modal-state')).toHaveTextContent('subscriber-7|');

    fireEvent.click(screen.getByRole('button', { name: 'حذف اشتراك Amina Hassan' }));
    expect(screen.getByTestId('subscriber-modal-state')).toHaveTextContent('subscriber-7|subscriber-7');
    expect(await storage.listSubscribers()).toHaveLength(1);
  });
});
