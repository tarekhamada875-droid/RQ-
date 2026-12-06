import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeAll, afterAll } from 'vitest';
import { CheckoutReceipt } from './CheckoutReceipt';
import type { Vehicle, Garage } from '../../types';

// Manual price override on the in-place receipt (owner decision 2026-12-06):
// a tiny dotted chip under the duration pill opens a discount-only dialog
// (0..computed cost). The grace exit and subscribers must never show it,
// and the confirmed checkout must carry the override to the parent's
// confirmCheckOut chain (which forwards it to the Worker).

// The receipt ticks against server time — pin it 6h ahead of the fixture's
// entryTime so the car is ~6h inside (well past the 5-min grace window).
const SERVER_NOW = new Date('2026-12-06T12:00:00.000Z');
vi.mock('../../hooks/serverTimeContext', () => ({
  useServerTimeNow: () => SERVER_NOW,
}));

// jsdom lacks matchMedia and animate for the seal overlay's CSS classes —
// the component only toggles classNames, so nothing else is needed.

const GARAGE: Garage = { id: 'g-1', name: 'جراج 1', hourlyRate: 10 } as unknown as Garage;

const INSIDE_VEHICLE: Vehicle = {
  id: 'س5',
  plateNumber: 'س 5',
  plateNumberRaw: 'س5',
  entryTime: new Date(SERVER_NOW.getTime() - 6 * 60 * 60 * 1000) as any,
  type: 'hourly',
  garageId: 'g-1',
  status: 'inside',
  enteredByEntityId: 'g-1',
  enteredByRole: 'garage',
} as unknown as Vehicle;

const SUBSCRIBER_VEHICLE: Vehicle = {
  ...INSIDE_VEHICLE,
  id: 'س7',
  plateNumberRaw: 'س7',
  isSubscriber: true,
} as Vehicle;

const GRACE_VEHICLE: Vehicle = {
  ...INSIDE_VEHICLE,
  id: 'س9',
  plateNumberRaw: 'س9',
  entryTime: new Date(SERVER_NOW.getTime() - 30 * 1000) as any,
} as Vehicle;

const EDIT_CHIP_LABEL = 'تعديل السعر';
const CLEAR_CHIP_LABEL = 'إلغاء التعديل';
const APPLY_LABEL = 'تطبيق';
const BACK_LABEL = 'رجوع';

function renderReceipt(vehicle: Vehicle = INSIDE_VEHICLE, overrides: Record<string, unknown> = {}) {
  const props = {
    vehicle,
    garage: GARAGE,
    onConfirm: vi.fn(),
    onDelete: vi.fn(),
    isLoading: false,
    loadingType: null,
    coolDownMs: 0,
    ...overrides,
  };
  render(<CheckoutReceipt {...props as any} />);
  return props;
}

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
});

afterAll(() => {
  vi.unstubAllGlobals();
});

describe('CheckoutReceipt manual price override', () => {
  it('shows the edit chip for a paid stay and opens the discount dialog', () => {
    renderReceipt();
    const chip = screen.getByRole('button', { name: EDIT_CHIP_LABEL });
    fireEvent.click(chip);
    // The dialog states the computed cost (6h × 10 EGP/h = 60 ج.م).
    expect(screen.getByText(/السعر المحسوب/)).toHaveTextContent('٦٠');
    expect(screen.getByRole('button', { name: APPLY_LABEL })).toBeTruthy();
  });

  it('applies a discount and passes it to onConfirm on the two-tap checkout', () => {
    const props = renderReceipt();
    fireEvent.click(screen.getByRole('button', { name: EDIT_CHIP_LABEL }));
    const input = screen.getByLabelText('تعديل سعر الخروج');
    fireEvent.change(input, { target: { value: '40' } });
    fireEvent.click(screen.getByRole('button', { name: APPLY_LABEL }));
    // Dialog closed, the receipt shows the discounted price and the tag.
    expect(screen.queryByRole('button', { name: APPLY_LABEL })).toBeNull();
    expect(screen.getByText('سعر معدل')).toBeTruthy();
    expect(screen.getByText('٤٠')).toBeTruthy();
    // Two-tap arm + confirm carries the override to the parent.
    fireEvent.click(screen.getByLabelText(/بدء تأكيد خروج/));
    fireEvent.click(screen.getByLabelText(/تأكيد خروج/));
    expect(props.onConfirm).toHaveBeenCalledTimes(1);
    expect(props.onConfirm).toHaveBeenCalledWith(INSIDE_VEHICLE, 40);
  });

  it('refuses an override above the computed cost and keeps the dialog open', async () => {
    renderReceipt();
    fireEvent.click(screen.getByRole('button', { name: EDIT_CHIP_LABEL }));
    fireEvent.change(screen.getByLabelText('تعديل سعر الخروج'), { target: { value: '61' } });
    fireEvent.click(screen.getByRole('button', { name: APPLY_LABEL }));
    // ConfirmDialog runs onConfirm through an async runner — wait for the
    // validation error to surface before asserting the dialog stayed open.
    await waitFor(() =>
      expect(screen.getByRole('alert')).toHaveTextContent('السعر لازم يكون بين 0 والسعر المحسوب'),
    );
    expect(screen.getByRole('button', { name: APPLY_LABEL })).toBeTruthy();
  });

  it('accepts 0 as a full-discount override', () => {
    const props = renderReceipt();
    fireEvent.click(screen.getByRole('button', { name: EDIT_CHIP_LABEL }));
    fireEvent.change(screen.getByLabelText('تعديل سعر الخروج'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: APPLY_LABEL }));
    expect(screen.getByText('سعر معدل')).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/بدء تأكيد خروج/));
    fireEvent.click(screen.getByLabelText(/تأكيد خروج/));
    expect(props.onConfirm).toHaveBeenCalledWith(INSIDE_VEHICLE, 0);
  });

  it('clears the override back to the computed price', () => {
    const props = renderReceipt();
    fireEvent.click(screen.getByRole('button', { name: EDIT_CHIP_LABEL }));
    fireEvent.change(screen.getByLabelText('تعديل سعر الخروج'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: APPLY_LABEL }));
    expect(screen.getByText('٢٥')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: CLEAR_CHIP_LABEL }));
    expect(screen.getByText('٦٠')).toBeTruthy();
    expect(screen.queryByText('سعر معدل')).toBeNull();
    fireEvent.click(screen.getByLabelText(/بدء تأكيد خروج/));
    fireEvent.click(screen.getByLabelText(/تأكيد خروج/));
    expect(props.onConfirm).toHaveBeenCalledWith(INSIDE_VEHICLE, undefined);
  });

  it('backs out of the dialog without changing the price', () => {
    const props = renderReceipt();
    fireEvent.click(screen.getByRole('button', { name: EDIT_CHIP_LABEL }));
    fireEvent.change(screen.getByLabelText('تعديل سعر الخروج'), { target: { value: '10' } });
    fireEvent.click(screen.getByRole('button', { name: BACK_LABEL }));
    expect(screen.getByText('٦٠')).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/بدء تأكيد خروج/));
    fireEvent.click(screen.getByLabelText(/تأكيد خروج/));
    expect(props.onConfirm).toHaveBeenCalledWith(INSIDE_VEHICLE, undefined);
  });

  it('shows no edit chip inside the grace window (price is definitionally 0)', () => {
    renderReceipt(GRACE_VEHICLE);
    expect(screen.queryByRole('button', { name: EDIT_CHIP_LABEL })).toBeNull();
  });

  it('shows no edit chip for subscribers (no price exists)', () => {
    renderReceipt(SUBSCRIBER_VEHICLE);
    expect(screen.queryByRole('button', { name: EDIT_CHIP_LABEL })).toBeNull();
  });

  // Entry-type correction (parked item #2, owner 2026-12-06): the type chip
  // arms to the OTHER type with a price preview, then confirms on the second
  // tap — the same two-step language as checkout and delete.
  const TYPE_CHIP_LABEL = 'تغيير النوع';

  it('arms the type chip on the first tap and fires onChangeType on the second', () => {
    const onChangeType = vi.fn();
    renderReceipt(INSIDE_VEHICLE, { onChangeType });
    const chip = screen.getByRole('button', { name: TYPE_CHIP_LABEL });
    fireEvent.click(chip);
    // Armed state names the target type (hourly → مبيت) with the preview.
    const armed = screen.getByRole('button', { name: /تأكيد تغيير النوع إلى مبيت/ });
    expect(armed).toBeTruthy();
    fireEvent.click(armed);
    expect(onChangeType).toHaveBeenCalledTimes(1);
    expect(onChangeType).toHaveBeenCalledWith(INSIDE_VEHICLE, 'overnight');
  });

  it('shows no type chip for subscribers or without the onChangeType authority', () => {
    renderReceipt(SUBSCRIBER_VEHICLE, { onChangeType: vi.fn() });
    expect(screen.queryByRole('button', { name: TYPE_CHIP_LABEL })).toBeNull();
    renderReceipt();
    expect(screen.queryByRole('button', { name: TYPE_CHIP_LABEL })).toBeNull();
  });
});
