import { createRef, memo } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, vi } from 'vitest';
import { RegistrationCard } from './RegistrationCard';
import { CheckoutReceipt, CHECKOUT_PAPER_ARIA, DELETE_KNOB_ARIA } from './CheckoutReceipt';
import type { Vehicle } from '../../types';
import { createMemoryNotebookStorage } from '../../offline/memoryStorage';
import { setNotebookForTests } from '../../offline/notebookInstance';
import { sweepAllPlateFlights } from './plateFlight';


// The wind fall launches two frames after the tap (the counter card must be
// measured first). Without this file-level sweep a finished test's pending
// launch leaks its clone into the next test's DOM queries.
afterEach(async () => {
  if (!vi.isFakeTimers()) {
    await act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    });
  }
  sweepAllPlateFlights();
  document.querySelectorAll('[data-rq-flight]').forEach((el) => el.remove());
});

vi.mock('../../utils/ThemeContext', () => ({
  useTheme: () => ({ theme: 'light' }),
}));

const keyboardSpy = vi.hoisted(() => ({ renders: 0 }));
export const getKeyboardSpy = () => keyboardSpy;
vi.mock('./LicensePlateKeyboard', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./LicensePlateKeyboard')>();
  const Actual = actual.LicensePlateKeyboard;
  const Spy = memo((props: any) => {
    keyboardSpy.renders += 1;
    return <Actual {...props} />;
  });
  return { LicensePlateKeyboard: Spy as typeof actual.LicensePlateKeyboard };
});

const serviceMocks = vi.hoisted(() => ({
  getVehicleDocOnce: vi.fn(),
}));

// The in-place receipt ticks against server time (useServerTimeNow).
// jsdom has no ServerTimeProvider, so mock it ~6h AFTER module load
// (INSIDE_VEHICLE.entryTime = new Date() at import): the 5-minute
// grace window is long past, so the receipt shows the checkout arrows.
vi.mock('../../hooks/serverTimeContext', () => ({
  ServerTimeProvider: ({ children }: any) => children,
  useServerTimeNow: () => new Date(Date.now() + 6 * 60 * 60 * 1000),
}));

vi.mock('../../services', () => {
  const _svc = {
    getVehicleDocOnce: serviceMocks.getVehicleDocOnce,
  };
  return { garageService: _svc, garageDeletionService: _svc, delegateService: _svc, adminService: _svc, authService: _svc };
});

// The inside-car lookup now reads the phone's notebook (Phase 5 sweep):
// tests seed a memory notebook instead of mocking a server read.
export const makeNotebookCar = (v: Vehicle, overrides: Record<string, unknown> = {}) => ({
  id: v.plateNumberRaw,
  plateNumber: v.plateNumber,
  plateNumberRaw: v.plateNumberRaw,
  type: v.type === 'overnight' ? 'overnight' : 'hourly',
  status: 'inside',
  isSubscriber: false,
  entryTime: typeof v.entryTime === 'number' ? v.entryTime : new Date(v.entryTime as any).getTime(),
  exitTime: null,
  totalCost: null,
  enteredByUid: 'test-uid',
  enteredByEntityId: 'garage-accessibility-test',
  enteredByRole: 'garage',
  enteredByName: 'Garage',
  chipSeq: null,
  ...overrides,
});

export const seedNotebook = async (cars: ReturnType<typeof makeNotebookCar>[] = []) => {
  const storage = createMemoryNotebookStorage();
  for (const car of cars) {
    await storage.putCar(car as any);
  }
  setNotebookForTests(storage);
};

export const INSIDE_VEHICLE: Vehicle = {
  id: 'س5',
  plateNumber: 'س 5',
  plateNumberRaw: 'س5',
  entryTime: new Date() as any,
  type: 'hourly',
  garageId: 'garage-accessibility-test',
  status: 'inside',
} as any;

// CheckoutReceipt strings (in-place receipt). Owner-approved redesign
// (design-lab checkout-v9, 2026-12-14): the paper is the checkout button
// (tap twice), deletion is a red slide with a trash-icon knob. The aria
// labels are imported from the component so tests can never drift from
// the real strings.
export const RECEIPT_PAPER = CHECKOUT_PAPER_ARIA;
export const DELETE_KNOB = DELETE_KNOB_ARIA;

// Echo row as the Worker check-in response records it (id = normalized raw).
export const ECHO_VEHICLE: Vehicle = {
  id: 'س5',
  plateNumber: 'س 5',
  plateNumberRaw: 'س5',
  entryTime: '2026-11-30T18:00:00.000Z' as any,
  type: 'hourly',
  garageId: 'garage-accessibility-test',
  status: 'inside',
} as any;

export const renderRegistrationCard = (overrides: Record<string, unknown> = {}) => {
  const props = {
    isInputFocused: false,
    setIsInputFocused: vi.fn(),
    plateInputRef: createRef<HTMLInputElement>(),
    garage: { id: 'garage-accessibility-test', hourlyRate: 10, overnightRate: 20 } as any,
    handleCheckIn: vi.fn(),
    onConfirmCheckOut: vi.fn(),
    onDeleteVehicle: vi.fn(),
    closeKeyboard: vi.fn(),
    inputRef: createRef<HTMLDivElement>(),
    ...overrides,
  };
  const view = render(<RegistrationCard {...props as any} />);
  return { props, view };
};

// Pure-button keypad: no <input> element. The plate display is a div with
// role="textbox". Tests verify the rendered text content, not input.value.
// getByLabelText (not getByRole): while the checkout receipt owns the card
// the plate display stays visible while the receipt is open (owner decision
// 2026-12-16: no squash, no empty space), so the text query stays reliable.
export const getPlateText = () => {
  const plateDisplay = screen.getByLabelText('رقم لوحة السيارة');
  return plateDisplay.textContent || '';
};

export const typePlateSa5 = () => {
  fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
  fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));
  return getPlateText();
};

export { RegistrationCard, CheckoutReceipt, CHECKOUT_PAPER_ARIA, DELETE_KNOB_ARIA };
