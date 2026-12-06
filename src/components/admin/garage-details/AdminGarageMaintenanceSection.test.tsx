import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AdminGarageMaintenanceSection } from './AdminGarageMaintenanceSection';

// Phase 2 (owner connected-audit plan): the maintenance healer card must
// (a) show the current server counter, (b) put a confirm dialog between the
// button and the destructive recalc call, (c) toast the server's real count
// on success and refresh admin lists, and (d) toast an error and close the
// dialog when the Worker rejects.

vi.mock('../../../services', () => ({
  garageService: {
    recalculateCarsInside: vi.fn(),
  },
}));

vi.mock('../../../hooks/toast', () => ({
  useToast: () => ({ showToast: showToastMock }),
}));

import { garageService } from '../../../services';

const recalcMock = vi.mocked(garageService.recalculateCarsInside);
const showToastMock = vi.fn();

const garageBase: any = {
  id: 'g-1',
  name: '\u062c\u0631\u0627\u062d \u0627\u0644\u0639\u0628\u0626\u0629 11',
  carsInside: 7,
};

const CARD_TITLE = '\u0625\u0639\u0627\u062f\u0629 \u062d\u0633\u0627\u0628 \u0627\u0644\u0633\u064a\u0627\u0631\u0627\u062a \u0628\u0627\u0644\u062f\u0627\u062e\u0644';
const BUTTON_LABEL = '\u0625\u0639\u0627\u062f\u0629 \u0627\u0644\u062d\u0633\u0627\u0628';

const renderCard = (props: Partial<Parameters<typeof AdminGarageMaintenanceSection>[0]> = {}) =>
  render(<AdminGarageMaintenanceSection garage={garageBase} {...props} />);

const openDialogAndConfirm = () => {
  fireEvent.click(screen.getByRole('button', { name: BUTTON_LABEL }));
  const confirmButtons = screen.getAllByRole('button', { name: BUTTON_LABEL });
  // [0] = the card button, [1] = the dialog's confirm button.
  fireEvent.click(confirmButtons[confirmButtons.length - 1]);
};

beforeEach(() => {
  vi.clearAllMocks();
});

describe('AdminGarageMaintenanceSection', () => {
  it('renders the card title and the current inside count from the garage doc', () => {
    renderCard();
    expect(screen.getByText(CARD_TITLE)).toBeTruthy();
    // The count is rendered as "٧ سيارة" inside the current-count line.
    expect(
      screen.getByText((_, el) => el?.textContent === '٧ سيارة'),
    ).toBeTruthy();
    expect(recalcMock).not.toHaveBeenCalled();
  });

  it('recalculates only after the confirm dialog, toasts the real count, and refreshes admin lists', async () => {
    recalcMock.mockResolvedValueOnce(9);
    const onRefreshAdminLists = vi.fn().mockResolvedValue(undefined);
    renderCard({ onRefreshAdminLists });

    openDialogAndConfirm();

    await waitFor(() => {
      expect(recalcMock).toHaveBeenCalledWith('g-1');
      expect(onRefreshAdminLists).toHaveBeenCalledTimes(1);
    });
    expect(showToastMock).toHaveBeenCalledWith(
      expect.stringContaining('٩'),
      'success',
    );
  });

  it('toasts an error and closes the dialog when the Worker rejects', async () => {
    recalcMock.mockRejectedValueOnce(new Error('boom'));
    renderCard({ onRefreshAdminLists: vi.fn().mockResolvedValue(undefined) });

    openDialogAndConfirm();

    await waitFor(() => {
      expect(recalcMock).toHaveBeenCalledWith('g-1');
      expect(showToastMock).toHaveBeenCalledWith(
        expect.any(String),
        'error',
      );
    });
    // Dialog closed: only the card button remains.
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: BUTTON_LABEL })).toHaveLength(1);
    });
  });
});
