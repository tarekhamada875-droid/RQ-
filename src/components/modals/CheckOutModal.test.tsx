import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { CheckOutModal } from './CheckOutModal';
import { ServerTimeProvider } from '../../hooks/serverTimeContext';

const now = new Date('2026-10-15T12:00:00.000Z');

vi.mock('../../hooks/serverTimeContext', () => ({
  ServerTimeProvider: ({ children }: any) => children,
  useServerTimeNow: () => now,
}));

vi.mock('../ui/EgyptianPlate', () => ({
  EgyptianPlate: ({ plateNumber }: { plateNumber: string }) => <span>{plateNumber}</span>,
}));

const makeProps = (minutesSinceEntry = 60) => {
  return {
    selectedVehicle: {
      id: 'vehicle-1',
      plateNumber: 'ABC 123',
      entryTime: new Date(now.getTime() - minutesSinceEntry * 60 * 1000),
      isSubscriber: false,
      type: 'hourly',
      staffId: null,
      enteredByEntityId: 'garage-1',
      enteredByRole: 'garage',
      staffName: 'مدير الجراج',
    } as any,
    garage: {
      id: 'garage-1',
      name: 'Test Garage',
      hourlyRate: 10,
      overnightRate: 30,
    } as any,
    isLoading: false,
    loadingType: null,
    now,
    onConfirm: vi.fn(),
    onDelete: vi.fn(),
    onCancel: vi.fn(),
  };
};

beforeEach(() => {
  vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({
    matches: false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('CheckOutModal icon actions', () => {
  it('gives the two side actions distinct names and preserves left-side checkout confirmation', () => {
    const props = makeProps();
    render(<ServerTimeProvider><CheckOutModal {...props} /></ServerTimeProvider>);

    const leftButton = screen.getByRole('button', { name: 'بدء تأكيد خروج السيارة من الجانب الأيسر' });
    const rightButton = screen.getByRole('button', { name: 'بدء تأكيد خروج السيارة من الجانب الأيمن' });
    expect(leftButton).toHaveAccessibleName();
    expect(rightButton).toHaveAccessibleName();
    expect(leftButton.getAttribute('aria-label')).not.toBe(rightButton.getAttribute('aria-label'));
    screen.getAllByRole('button').forEach((button) => expect(button).toHaveAccessibleName());

    fireEvent.click(leftButton);
    const confirmButton = screen.getByRole('button', { name: 'تأكيد خروج السيارة ABC 123' });
    expect(confirmButton).toHaveAccessibleName();
    fireEvent.click(confirmButton);
    expect(props.onConfirm).toHaveBeenCalledOnce();
  });

  it('preserves the right-side confirmation action', () => {
    render(<ServerTimeProvider><CheckOutModal {...makeProps()} /></ServerTimeProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'بدء تأكيد خروج السيارة من الجانب الأيمن' }));
    expect(screen.getByRole('button', { name: 'تأكيد خروج السيارة ABC 123' })).toBeInTheDocument();
  });

  it('keeps one delete action visible regardless of entry age', () => {
    const props = makeProps(2);
    render(<ServerTimeProvider><CheckOutModal {...props} /></ServerTimeProvider>);

    screen.getAllByRole('button').forEach((button) => expect(button).toHaveAccessibleName());
    fireEvent.click(screen.getByRole('button', { name: 'إغلاق' }));
    expect(props.onCancel).toHaveBeenCalledOnce();

    expect(screen.getAllByRole('button', { name: 'امسح العربية (دخول غلط)' })).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'امسح العربية (دخول غلط)' }));
    expect(props.onDelete).toHaveBeenCalledOnce();
  });

  it('allows a garage owner to delete only a vehicle they entered', () => {
    const props = makeProps(2);
    props.selectedVehicle.staffId = 'garage-1';
    props.selectedVehicle.enteredByEntityId = 'garage-1';
    props.selectedVehicle.enteredByRole = 'garage';
    render(<ServerTimeProvider><CheckOutModal {...props} /></ServerTimeProvider>);

    expect(screen.getByRole('button', { name: 'امسح العربية (دخول غلط)' })).toBeInTheDocument();
  });

  it('hides delete for another account and for legacy records without stable entrant metadata', () => {
    const otherUserProps = makeProps(2);
    otherUserProps.selectedVehicle.enteredByEntityId = 'other-user-2';
    otherUserProps.selectedVehicle.staffId = 'other-user-2';
    const { rerender } = render(<ServerTimeProvider><CheckOutModal {...otherUserProps} /></ServerTimeProvider>);
    expect(screen.queryByRole('button', { name: 'امسح العربية (دخول غلط)' })).toBeNull();

    const legacyProps = makeProps(2);
    delete legacyProps.selectedVehicle.enteredByEntityId;
    delete legacyProps.selectedVehicle.enteredByRole;
    rerender(<ServerTimeProvider><CheckOutModal {...legacyProps} /></ServerTimeProvider>);
    expect(screen.queryByRole('button', { name: 'امسح العربية (دخول غلط)' })).toBeNull();
  });

  it('keeps the delete action available hours after check-in \u2014 no time window (owner rule 2026-12-05)', () => {
    render(<ServerTimeProvider><CheckOutModal {...makeProps(6)} /></ServerTimeProvider>);

    expect(screen.getByRole('button', { name: '\u0627\u0645\u0633\u062d \u0627\u0644\u0639\u0631\u0628\u064a\u0629 (\u062f\u062e\u0648\u0644 \u063a\u0644\u0637)' })).toBeInTheDocument();
  });
});
