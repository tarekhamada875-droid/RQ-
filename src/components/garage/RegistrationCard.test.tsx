import { createRef, memo } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegistrationCard } from './RegistrationCard';
import { CheckoutReceipt, CHECKOUT_PAPER_ARIA, DELETE_KNOB_ARIA } from './CheckoutReceipt';
import type { Vehicle } from '../../types';
import { createMemoryNotebookStorage } from '../../offline/memoryStorage';
import { setNotebookForTests } from '../../offline/notebookInstance';
import { sweepAllPlateFlights, PLATE_FLIGHT_MS } from './plateFlight';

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
const makeNotebookCar = (v: Vehicle, overrides: Record<string, unknown> = {}) => ({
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

const seedNotebook = async (cars: ReturnType<typeof makeNotebookCar>[] = []) => {
  const storage = createMemoryNotebookStorage();
  for (const car of cars) {
    await storage.putCar(car as any);
  }
  setNotebookForTests(storage);
};

const INSIDE_VEHICLE: Vehicle = {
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
const RECEIPT_PAPER = CHECKOUT_PAPER_ARIA;
const DELETE_KNOB = DELETE_KNOB_ARIA;

// Echo row as the Worker check-in response records it (id = normalized raw).
const ECHO_VEHICLE: Vehicle = {
  id: 'س5',
  plateNumber: 'س 5',
  plateNumberRaw: 'س5',
  entryTime: '2026-11-30T18:00:00.000Z' as any,
  type: 'hourly',
  garageId: 'garage-accessibility-test',
  status: 'inside',
} as any;

const renderRegistrationCard = (overrides: Record<string, unknown> = {}) => {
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
const getPlateText = () => {
  const plateDisplay = screen.getByLabelText('رقم لوحة السيارة');
  return plateDisplay.textContent || '';
};

const typePlateSa5 = () => {
  fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
  fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));
  return getPlateText();
};

describe('RegistrationCard accessible plate input', () => {
  beforeEach(async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    // Default: the notebook has never seen any plate (fresh memory storage).
    await seedNotebook();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('names the plate display and describes the custom keyboard', () => {
    renderRegistrationCard();

    const plateDisplay = screen.getByRole('textbox', { name: 'رقم لوحة السيارة' });
    expect(plateDisplay).toHaveAttribute('aria-describedby', 'registration-plate-input-description');
    expect(document.getElementById('registration-plate-input-description'))
      .toHaveTextContent('استخدم لوحة المفاتيح الظاهرة لإدخال أحرف وأرقام اللوحة المصرية.');
  });

  it('keeps the virtual keyboard updating the plate value (pure button state)', () => {
    renderRegistrationCard({ isInputFocused: true });

    fireEvent.click(screen.getByRole('button', { name: 'رقم ١' }));

    // The plate display should now contain '1' (rendered as ١ via formatArabicDigits).
    const plateText = getPlateText();
    expect(plateText).toContain('١');
  });

  it('outside taps never disturb the keypad while a draft exists (owner rule 2026-12-17) — the escape returns only when the draft is fully deleted', () => {
    const setIsInputFocused = vi.fn();
    renderRegistrationCard({ isInputFocused: true, setIsInputFocused });

    typePlateSa5();
    fireEvent.mouseDown(document.body);
    expect(setIsInputFocused).not.toHaveBeenCalled();

    // Delete every typed character — the outside tap works again.
    fireEvent.click(screen.getByRole('button', { name: 'حذف آخر حرف' }));
    fireEvent.click(screen.getByRole('button', { name: 'حذف آخر حرف' }));
    fireEvent.mouseDown(document.body);
    expect(setIsInputFocused).toHaveBeenCalledWith(false);
  });
});

describe('RegistrationCard already-inside mode (notebook lookup, phase 5 sweep 2026-12-19)', () => {
  beforeEach(async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    await seedNotebook();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('never flips to the checkout receipt while a check-in is in flight', async () => {
    let resolveCheckIn!: (value: string | null) => void;
    const handleCheckIn = vi.fn(() => new Promise<string | null>((resolve) => {
      resolveCheckIn = resolve;
    }));
    const { view } = renderRegistrationCard({ isInputFocused: true, handleCheckIn });

    const typed = typePlateSa5();
    expect(typed).toContain('س');
    expect(typed).toContain('٥');
    expect(handleCheckIn).not.toHaveBeenCalled();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
    });
    expect(handleCheckIn).toHaveBeenCalledWith('hourly', expect.stringContaining('س'));

    // PR-U regression guard, adapted to the server-lookup world: the draft is
    // cleared at submit start, so no late lookup response can flip the action
    // area to the red checkout button mid-submit. (Previously this test
    // simulated the streamed vehicles list gaining the car mid-submit.)
    view.rerender(<RegistrationCard
      isInputFocused={true}
      setIsInputFocused={vi.fn()}
      plateInputRef={createRef<HTMLInputElement>()}
      garage={{ id: 'garage-accessibility-test', hourlyRate: 10, overnightRate: 20 } as any}
      handleCheckIn={handleCheckIn}
      onConfirmCheckOut={vi.fn()}
      onDeleteVehicle={vi.fn()}
      closeKeyboard={vi.fn()}
      inputRef={createRef<HTMLDivElement>()}
    /> as any);

    expect(screen.queryByText('إصدار فاتورة خروج')).toBeNull();
    expect(screen.queryByText('السيارة موجودة حالياً بالداخل')).toBeNull();

    await act(async () => {
      resolveCheckIn(null);
    });
    expect(screen.queryByText('إصدار فاتورة خروج')).toBeNull();
    expect(getPlateText()).toBe('');
  });

  it('shows the checkout receipt when the notebook says the typed plate is inside', async () => {
    const onConfirmCheckOut = vi.fn();
    await seedNotebook([makeNotebookCar(INSIDE_VEHICLE)]);
    renderRegistrationCard({ isInputFocused: true, onConfirmCheckOut, receiptCoolDownMs: 0 });

    typePlateSa5();

    // The lookup is debounced 250ms, then the in-place receipt renders
    // (option C: the receipt replaces the red-button strip, no modal detour).
    await screen.findByRole('button', { name: RECEIPT_PAPER });

    // Owner-approved flow: tap the paper once to arm, once more to confirm.
    const paper = screen.getByRole('button', { name: RECEIPT_PAPER });
    fireEvent.click(paper);
    expect(paper.className).toContain('receipt-paper-armed');
    fireEvent.click(paper);
    expect(onConfirmCheckOut).toHaveBeenCalledTimes(1);
    expect(onConfirmCheckOut).toHaveBeenCalledWith(
      expect.objectContaining({ plateNumberRaw: 'س5', status: 'inside' }),
    );
    expect(getPlateText()).toBe('');
  });

  it('keeps the plate display visible while the receipt is open and closes the receipt on the confirm beat (owner decision 2026-12-16: no checkout animations, no empty space)', async () => {
    const storage = createMemoryNotebookStorage();
    // Entered 2h ago: outside the free grace window, so the paper offers the
    // checkout (a 0-price grace paper is inert by design — owner report).
    const parkedVehicle = { ...INSIDE_VEHICLE, entryTime: new Date(Date.now() - 2 * 60 * 60 * 1000) as any };
    await storage.putCar(makeNotebookCar(parkedVehicle) as any);
    setNotebookForTests(storage);
    const onConfirmCheckOut = vi.fn(async () => {
      await storage.deleteCar(parkedVehicle.plateNumberRaw);
    });
    renderRegistrationCard({ isInputFocused: true, onConfirmCheckOut, receiptCoolDownMs: 0 });

    typePlateSa5();
    await screen.findByRole('button', { name: RECEIPT_PAPER });

    // No squash: the plate card stays visible (with the plate text) while
    // the receipt is open — no empty hand-off space.
    const plateCard = screen.getByLabelText('رقم لوحة السيارة');
    expect(plateCard).not.toHaveStyle('visibility: hidden');
    expect(getPlateText()).toContain('س');

    // Confirm the checkout (tap once to arm, once more to confirm — the
    // owner double-tap flow) → the receipt AND the delete bar close on the
    // same beat: no lingering card, no waiting for the background write.
    fireEvent.click(screen.getByRole('button', { name: RECEIPT_PAPER })); // arm
    fireEvent.click(screen.getByRole('button', { name: RECEIPT_PAPER })); // confirm
    expect(onConfirmCheckOut).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: RECEIPT_PAPER })).toBeNull();
    expect(screen.queryByText(DELETE_KNOB_ARIA)).toBeNull();
    expect(getPlateText()).toBe('');
  });

  it('hides the checkout button while the price is still 0 inside the free grace window (owner report 2026-12-05)', async () => {
    // The receipt ticks against mocked server time (Date.now() + 6h).
    // An entry 60s before that is inside the 5-minute grace window, so
    // the price is definitionally 0 — the receipt must offer NO checkout:
    // the delete button stands alone and is the way out (erase as if the
    // entry never existed).
    const graceVehicle: Vehicle = {
      ...INSIDE_VEHICLE,
      entryTime: new Date(Date.now() + 6 * 60 * 60 * 1000 - 60 * 1000) as any,
    };
    const onConfirmCheckOut = vi.fn();
    await seedNotebook([makeNotebookCar(graceVehicle)]);
    renderRegistrationCard({ isInputFocused: true, onConfirmCheckOut, receiptCoolDownMs: 0 });

    typePlateSa5();

    // The delete exit is present…
    expect(await screen.findByRole('button', { name: DELETE_KNOB })).toBeInTheDocument();
    // …and there is NO paper at all (owner decision 2026-12-17: no price to
    // settle means no receipt — the red bar stands alone as the exit).
    expect(document.querySelector('.receipt-paper')).toBeNull();
    expect(screen.queryByRole('button', { name: RECEIPT_PAPER })).toBeNull();
    expect(screen.queryByText('\u062e\u0631\u0648\u062c')).toBeNull();
    expect(onConfirmCheckOut).not.toHaveBeenCalled();
  });

  it('shows the ساعة/مبيت buttons when the notebook has no inside car for the typed plate', async () => {
    renderRegistrationCard({ isInputFocused: true });

    typePlateSa5();

    // Let the debounced notebook lookup settle (250ms) — it answers null.
    await new Promise((resolve) => setTimeout(resolve, 350));
    // No record for this plate → check-in buttons stay (never the red button).
    expect(screen.queryByText('إصدار فاتورة خروج')).toBeNull();
    expect(screen.getByRole('button', { name: /^ساعة/ })).toBeInTheDocument();
  });

  it('restores the typed plate when handleCheckIn returns one (warnings, retryable errors)', async () => {
    const handleCheckIn = vi.fn().mockResolvedValue('س 5');
    renderRegistrationCard({ isInputFocused: true, handleCheckIn });

    typePlateSa5();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
    });

    expect(getPlateText()).toContain('س');
  });

  it('a successful check-in leaves no flying plate clone behind (jsdom instant path)', async () => {
    const handleCheckIn = vi.fn().mockResolvedValue(null);
    renderRegistrationCard({ isInputFocused: true, handleCheckIn });

    typePlateSa5();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
    });

    expect(handleCheckIn).toHaveBeenCalledWith('hourly', expect.any(String));
    expect(getPlateText()).toBe('');
    expect(document.querySelectorAll('[data-rq-flight="plate"]')).toHaveLength(0);
  });

  // Owner videos (issue #1148, 2026-12-16): the fall used to wait behind
  // `await handleCheckIn` — on a real network the plate vanished, the card
  // sat dead under a grey veil, and the wind moment never came. These tests
  // pin the corrected order: the copy launches on the tap beat itself.
  describe('wind fall timing (issue #1148)', () => {
    const flightClones = () => document.querySelectorAll('[data-rq-flight="plate"]');

    beforeEach(() => {
      // jsdom has no Element.animate — same stub shape as the teardown suite.
      (HTMLElement.prototype as any).animate = function () {
        return { finished: { catch: () => {} }, cancel: vi.fn(), onfinish: null };
      };
    });

    afterEach(() => {
      delete (HTMLElement.prototype as any).animate;
      // The wind copies live outside the React root (document.body); RTL
      // cleanup never sees them. Left behind, their classes leak into the
      // next test's DOM queries.
      document.querySelectorAll('[data-rq-flight]').forEach((el) => el.remove());
    });

    // The fall starts two frames after the tap (the keyboard-close render
    // must reveal the counter card first so the fall can target it).
    const flushFlightFrames = () => act(async () => {
      await new Promise<void>((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
      });
    });

    it('launches the falling plate two frames after the tap, not after the write answers', async () => {
      let resolveCheckIn!: (value: string | null) => void;
      const handleCheckIn = vi.fn(() => new Promise<string | null>((resolve) => {
        resolveCheckIn = resolve;
      }));
      renderRegistrationCard({ isInputFocused: true, handleCheckIn });

      typePlateSa5();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
      });
      expect(flightClones()).toHaveLength(0); // waiting for the measure frames
      await flushFlightFrames();
      expect(flightClones()).toHaveLength(1);
      await act(async () => {
        resolveCheckIn(null);
      });
      // Success lets the fall run; its own onfinish removes the copy.
      expect(flightClones()).toHaveLength(1);
    });

    it('sweeps the falling copy away when a retryable failure restores the plate', async () => {
      let resolveCheckIn!: (value: string | null) => void;
      const handleCheckIn = vi.fn(() => new Promise<string | null>((resolve) => {
        resolveCheckIn = resolve;
      }));
      renderRegistrationCard({ isInputFocused: true, handleCheckIn, knownInsideVehicles: [] });

      typePlateSa5();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
      });
      await flushFlightFrames();
      expect(flightClones()).toHaveLength(1);

      await act(async () => {
        resolveCheckIn('س 5');
      });
      expect(flightClones()).toHaveLength(0);
      expect(getPlateText()).toContain('س');
    });

    it('a failure that resolves BEFORE the launch frames cancels the fall — no clone ever, gate released (owner report 2026-12-17)', async () => {
      let resolveCheckIn!: (value: string | null) => void;
      const handleCheckIn = vi.fn(() => new Promise<string | null>((resolve) => {
        resolveCheckIn = resolve;
      }));
      renderRegistrationCard({ isInputFocused: true, handleCheckIn, knownInsideVehicles: [] });

      typePlateSa5();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
      });
      // The write answers (retryable failure) while the fall is still only
      // scheduled — the launch must be cancelled, not just swept after.
      await act(async () => {
        resolveCheckIn('س 5');
      });
      expect(getPlateText()).toContain('س');

      await flushFlightFrames();
      expect(flightClones()).toHaveLength(0);
    });

    it('a landing event that never arrives cannot leave the plate copy on screen — the failsafe sweep removes it', async () => {
      // Real timers only: faking setTimeout freezes jsdom's rAF, and the
      // failsafe beat itself is what is under test here.
      const handleCheckIn = vi.fn(() => new Promise<string | null>(() => {}));
      renderRegistrationCard({ isInputFocused: true, handleCheckIn, knownInsideVehicles: [] });

      typePlateSa5();
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
      });
      await flushFlightFrames();
      expect(flightClones()).toHaveLength(1);

      // Past fall-end + 300ms the failsafe sweeps the decoration copy —
      // no landing event required. The counter itself was never coupled
      // to the fall (owner decision 2026-12-17).
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, PLATE_FLIGHT_MS + 400));
      });
      expect(flightClones()).toHaveLength(0);
    }, 10000);
  });

  it('restores the echo state with the restored plate (no stale red button)', async () => {
    // Plate restore happens after a failed check-in; the echo check must run
    // through the same canonical applyPlateChange path as keystrokes.
    const handleCheckIn = vi.fn().mockResolvedValue('س 5');
    renderRegistrationCard({
      isInputFocused: true,
      handleCheckIn,
      knownInsideVehicles: [],
    });

    typePlateSa5();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /^ساعة/ }));
    });

    expect(getPlateText()).toContain('س');
    expect(screen.queryByText('إصدار فاتورة خروج')).toBeNull();
  });
});

describe('RegistrationCard instant echo checkout (owner perf plan 2026-12-01)', () => {
  beforeEach(async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    await seedNotebook();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the checkout receipt on the keystroke itself when the plate is locally known \u2014 with no server read before it', async () => {
    const onConfirmCheckOut = vi.fn();
    // The notebook verification agrees with the echo (the car really is inside).
    await seedNotebook([makeNotebookCar(ECHO_VEHICLE)]);
    renderRegistrationCard({
      isInputFocused: true,
      onConfirmCheckOut,
      knownInsideVehicles: [ECHO_VEHICLE],
      receiptCoolDownMs: 0,
    });

    typePlateSa5();

    // Same beat as the keystroke \u2014 synchronous, no waitFor, no debounce,
    // no network wait.
    expect(screen.getByRole('button', { name: RECEIPT_PAPER })).toBeInTheDocument();

    // The debounced notebook verification still runs afterwards for the same
    // plate (authoritative correction pass). Let it settle (250ms debounce).
    await new Promise((resolve) => setTimeout(resolve, 350));
    // The notebook agrees \u2014 the receipt persists (now backed by the real doc).
    expect(screen.getByRole('button', { name: RECEIPT_PAPER })).toBeInTheDocument();

    // The checkout intent goes through the paper double-tap and carries
    // the authoritative vehicle doc.
    const paper = screen.getByRole('button', { name: RECEIPT_PAPER });
    fireEvent.click(paper);
    fireEvent.click(paper);
    expect(onConfirmCheckOut).toHaveBeenCalledWith(
      expect.objectContaining({ plateNumberRaw: 'س5', status: 'inside' }),
    );
  });

  it('swallows the reflex tap right after the receipt appears (owner report 2026-12-05)', async () => {
    // The receipt replaces the keypad strip exactly where the typing finger
    // rests, so the first tap must be inert: the 700ms tap-guard eats it.
    const onConfirmCheckOut = vi.fn();
    await seedNotebook([makeNotebookCar(INSIDE_VEHICLE)]);
    renderRegistrationCard({ isInputFocused: true, onConfirmCheckOut });

    typePlateSa5();
    await screen.findByRole('button', { name: RECEIPT_PAPER });

    // Reflex tap the instant the receipt appears \u2014 swallowed by the
    // 700ms tap-guard: the paper never arms, nothing fires.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECEIPT_PAPER }));
    });
    expect(document.querySelector('.receipt-paper-armed')).toBeNull();

    // After the guard lifts, the first tap arms the paper (hazard state,
    // the delete slide folds away)\u2026
    await new Promise((resolve) => setTimeout(resolve, 800));
    const paper = screen.getByRole('button', { name: RECEIPT_PAPER });
    await act(async () => {
      fireEvent.click(paper);
    });
    expect(document.querySelector('.receipt-paper-armed')).not.toBeNull();
    expect(document.querySelector('.receipt-dtrack-gone')).not.toBeNull();
    // \u2026but only the SECOND tap confirms \u2014 no accidental checkout.
    expect(onConfirmCheckOut).not.toHaveBeenCalled();
  });

  it('corrects a stale echo hit when the server verification says the car is not inside', async () => {
    // Echo claims inside (e.g. car left via another device after this device
    // checked it in), server doc disagrees \u2192 the receipt must disappear.
    renderRegistrationCard({
      isInputFocused: true,
      knownInsideVehicles: [ECHO_VEHICLE],
      receiptCoolDownMs: 0,
    });

    typePlateSa5();
    expect(screen.getByRole('button', { name: RECEIPT_PAPER })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: RECEIPT_PAPER })).toBeNull();
    });
  });

  it('does not show the receipt from the echo when the draft is only partially typed', () => {
    // Exact-match rule: the echo answers only when the typed characters
    // match the plate raw exactly — partial input never flips the banner.
    renderRegistrationCard({
      isInputFocused: true,
      knownInsideVehicles: [ECHO_VEHICLE],
      receiptCoolDownMs: 0,
    });

    fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));

    expect(screen.queryByText('إصدار فاتورة خروج')).toBeNull();
    expect(screen.getByRole('button', { name: /^ساعة/ })).toBeInTheDocument();
  });

  it('keeps the keyboard render-stable across background garage updates', () => {
    // Background Firestore snapshots give the garage prop a new object
    // identity. The keyboard must NOT re-render for those — its props
    // (onKeyPress identity, currentValue) must stay referentially stable.
    const { view } = renderRegistrationCard({ isInputFocused: true });
    const rendersAfterMount = keyboardSpy.renders;
    expect(rendersAfterMount).toBeGreaterThan(0);

    // A keystroke legitimately re-renders the keyboard (selected-key state).
    fireEvent.click(screen.getByRole('button', { name: 'رقم ١' }));
    const rendersAfterKeystroke = keyboardSpy.renders;
    expect(rendersAfterKeystroke).toBe(rendersAfterMount + 1);

    // Background garage snapshot (new object, same values) → zero keyboard renders.
    view.rerender(<RegistrationCard
      isInputFocused={true}
      setIsInputFocused={vi.fn()}
      plateInputRef={createRef<HTMLInputElement>()}
      garage={{ id: 'garage-accessibility-test', hourlyRate: 10, overnightRate: 20 } as any}
      handleCheckIn={vi.fn()}
      onConfirmCheckOut={vi.fn()}
      onDeleteVehicle={vi.fn()}
      closeKeyboard={vi.fn()}
      inputRef={createRef<HTMLDivElement>()}
    /> as any);
    expect(keyboardSpy.renders).toBe(rendersAfterKeystroke);

    // An echo update (check-in confirmed) is a legitimate keyboard render —
    // one, not a cascade.
    view.rerender(<RegistrationCard
      isInputFocused={true}
      setIsInputFocused={vi.fn()}
      plateInputRef={createRef<HTMLInputElement>()}
      garage={{ id: 'garage-accessibility-test', hourlyRate: 10, overnightRate: 20 } as any}
      handleCheckIn={vi.fn()}
      onConfirmCheckOut={vi.fn()}
      onDeleteVehicle={vi.fn()}
      closeKeyboard={vi.fn()}
      inputRef={createRef<HTMLDivElement>()}
      knownInsideVehicles={[ECHO_VEHICLE]}
    /> as any);
    expect(keyboardSpy.renders).toBe(rendersAfterKeystroke + 1);
  });
});

describe('RegistrationCard fly-to-plate slots (owner spec 2026-12-02)', () => {
  beforeEach(async () => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    await seedNotebook();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const getSlot = (key: string) => document.querySelector(`[data-slot="${key}"]`) as HTMLElement | null;

  it('fills number slots left-to-right and letter slots right-to-left (Arabic reading order)', () => {
    renderRegistrationCard({ isInputFocused: true });

    // first letter lands in the rightmost slot of the letters half
    fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
    fireEvent.click(screen.getByRole('button', { name: 'حرف ج' }));
    fireEvent.click(screen.getByRole('button', { name: 'رقم ١' }));
    fireEvent.click(screen.getByRole('button', { name: 'رقم ٢' }));

    expect(getSlot('l0')!.textContent).toBe('س'); // DOM l0 = visual rightmost (dir=rtl)
    expect(getSlot('l1')!.textContent).toBe('ج');
    expect(getSlot('l2')!.textContent).toBe('');
    expect(getSlot('n0')!.textContent).toBe('١'); // leftmost first
    expect(getSlot('n1')!.textContent).toBe('٢');
    expect(getSlot('n2')!.textContent).toBe('');
  });

  it('delete removes the most recently typed character across both halves', () => {
    renderRegistrationCard({ isInputFocused: true });

    fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));
    fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
    fireEvent.click(screen.getByRole('button', { name: 'حذف آخر حرف' }));

    // most recent was the letter — it goes first, the digit stays
    expect(getSlot('l0')!.textContent).toBe('');
    expect(getSlot('n0')!.textContent).toBe('٥');

    fireEvent.click(screen.getByRole('button', { name: 'حذف آخر حرف' }));
    expect(getSlot('n0')!.textContent).toBe('');
    expect(screen.queryByRole('button', { name: 'حذف آخر حرف' })).toBeNull();
  });

  it('caps the letters half at 4 (same as before the animation) — 5th letter is blocked with shake', () => {
    renderRegistrationCard({ isInputFocused: true });

    for (const name of ['حرف س', 'حرف ص', 'حرف ط', 'حرف ع']) {
      fireEvent.click(screen.getByRole('button', { name }));
    }
    fireEvent.click(screen.getByRole('button', { name: 'حرف م' })); // 5th — blocked + shake, no state change

    expect(getSlot('l0')!.textContent).toBe('س');
    expect(getSlot('l1')!.textContent).toBe('ص');
    expect(getSlot('l2')!.textContent).toBe('ط');
    expect(getSlot('l3')!.textContent).toBe('ع');
    expect(screen.queryByRole('button', { name: /^ساعة/ })).toBeInTheDocument(); // still valid → ready
  });

  it('highlights the plate as ready (brand-orange border) once it has 1+ digit and 1+ letter', () => {
    renderRegistrationCard({ isInputFocused: true });

    const plateDisplay = screen.getByRole('textbox', { name: 'رقم لوحة السيارة' });
    expect(plateDisplay.className).toContain('border-slate-900');
    expect(plateDisplay.className).not.toContain('border-amber-600');

    fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
    fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));

    expect(plateDisplay.className).toContain('border-amber-600');
  });

  describe('unmount teardown (audit 2026-12-02)', () => {
    const fakeAnims: Array<{ cancel: ReturnType<typeof vi.fn> }> = [];

    beforeEach(async () => {
      // jsdom has no Element.animate — install a stub that records cancel()s.
      (HTMLElement.prototype as any).animate = function () {
        const anim = { finished: { catch: () => {} }, cancel: vi.fn(), onfinish: null };
        fakeAnims.push(anim);
        return anim;
      };
    });

    afterEach(() => {
      delete (HTMLElement.prototype as any).animate;
      fakeAnims.length = 0;
    });

    it('cancels every in-flight animation when the card unmounts mid-flight — nothing leaks past teardown', () => {
      const { view } = renderRegistrationCard({ isInputFocused: true });

      fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
      fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));
      expect(fakeAnims).toHaveLength(2); // one flight per keystroke, both tracked

      view.unmount();

      expect(fakeAnims.length).toBeGreaterThan(0);
      expect(fakeAnims.every((a) => a.cancel.mock.calls.length === 1)).toBe(true);
    });
  });

  // ── Owner-approved checkout redesign (design-lab checkout-v9, 2026-12-14):
  // paper double-tap checkout + red slide-to-delete with finger-lift commit.
  describe('checkout redesign — paper double-tap + slide-to-delete', () => {
    const INSIDE_A: Vehicle = {
      id: '\u06335',
      plateNumber: '\u0633 5',
      plateNumberRaw: '\u06335',
      entryTime: '2026-11-30T18:00:00.000Z' as any,
      type: 'hourly',
      garageId: 'garage-accessibility-test',
      status: 'inside',
      enteredByEntityId: 'garage-accessibility-test',
      enteredByRole: 'garage',
    } as any;

    afterEach(() => {
      vi.useRealTimers();
    });

    const renderInsideReceipt = async () => {
      // The receipt renders from the echo instantly; the debounced notebook
      // verification must AGREE (otherwise it corrects the echo away and
      // unmounts the receipt mid-test).
      await seedNotebook([makeNotebookCar(INSIDE_A)]);
      return renderRegistrationCard({
        isInputFocused: true,
        knownInsideVehicles: [INSIDE_A],
        receiptCoolDownMs: 0,
        onConfirmCheckOut: vi.fn(),
        onDeleteVehicle: vi.fn(),
      });
    };

    // jsdom has no layout: the slide math needs real dimensions.
    const mockSlideWidths = () => {
      const track = document.querySelector('.receipt-dtrack') as HTMLElement;
      const knob = document.querySelector('.receipt-dknob') as HTMLElement;
      Object.defineProperty(track, 'clientWidth', { value: 320, configurable: true });
      Object.defineProperty(knob, 'offsetWidth', { value: 96, configurable: true });
    };

    it('two taps on the paper fire the checkout exactly once, and the seal is one line', async () => {
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      const paper = await screen.findByRole('button', { name: RECEIPT_PAPER });
      const confirmSpy = props.onConfirmCheckOut as ReturnType<typeof vi.fn>;

      // First tap: armed — hazard state, slide folded away, nothing fired.
      fireEvent.click(paper);
      expect(document.querySelector('.receipt-paper-armed')).not.toBeNull();
      expect(document.querySelector('.receipt-dtrack-gone')).not.toBeNull();
      expect(confirmSpy).not.toHaveBeenCalled();

      // Second tap: exactly one confirm with the authoritative vehicle.
      fireEvent.click(paper);
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(confirmSpy).toHaveBeenCalledWith(
        expect.objectContaining({ plateNumberRaw: '\u06335', status: 'inside' }),
      );
    });

    it('checkout confirm fires on the tap beat and nothing flies (no body clone)', async () => {
      (HTMLElement.prototype as any).animate = function () {
        return { finished: { catch: () => {} }, cancel: vi.fn(), onfinish: null };
      };
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      const paper = await screen.findByRole('button', { name: RECEIPT_PAPER });
      const confirmSpy = props.onConfirmCheckOut as ReturnType<typeof vi.fn>;

      fireEvent.click(paper); // arm
      fireEvent.click(paper); // confirm

      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(document.querySelectorAll('[data-rq-flight]')).toHaveLength(0);
      delete (HTMLElement.prototype as any).animate;
      document.querySelectorAll('[data-rq-flight]').forEach((el) => el.remove());
    });

    it('the first tap alone never fires; after 4s the arm reverts silently (owner simplification 2026-12-17: the yellow paper IS the instruction, no hint line)', async () => {
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      const paper = await screen.findByRole('button', { name: RECEIPT_PAPER });
      const confirmSpy = props.onConfirmCheckOut as ReturnType<typeof vi.fn>;

      // Fake timers start BEFORE the tap: the 4s arm timer must be
      // scheduled under them.
      vi.useFakeTimers();
      fireEvent.click(paper);
      expect(document.querySelector('.receipt-paper-armed')).not.toBeNull();
      // No hint line exists anywhere — the yellow paper IS the instruction.
      expect(screen.queryByText('\u0627\u0636\u063a\u0637 \u062a\u0627\u0646\u064a \u0644\u0644\u062a\u0623\u0643\u064a\u062f')).toBeNull();
      expect(document.querySelector('.receipt-armhint')).toBeNull();
      // The entry strip is the visible top line of the paper (owner design 5).
      expect(document.querySelector('.receipt-entrystrip')).not.toBeNull();
      // The retired theatrics exist nowhere (owner rule: the plate is the
      // only actor).
      expect(document.querySelector('.receipt-tape')).toBeNull();
      expect(document.querySelector('.receipt-armed-stage')).toBeNull();
      expect(document.querySelector('.receipt-shake')).toBeNull();

      act(() => {
        vi.advanceTimersByTime(3999);
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      expect(document.querySelector('.receipt-paper-armed')).not.toBeNull();
      // The final millisecond reverts the arm…
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(document.querySelector('.receipt-paper-armed')).toBeNull();
      expect(document.querySelector('.receipt-dtrack-gone')).toBeNull();
      // …and even a full extra hold-equivalent of waiting never fires.
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(confirmSpy).not.toHaveBeenCalled();
      vi.useRealTimers();
    });

    it('delete: the knob follows the finger — lifting before the END never fires (owner report 2026-12-19: no racing, no flinging)', async () => {
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_PAPER });
      mockSlideWidths();
      const knob = screen.getByRole('button', { name: DELETE_KNOB });
      const deleteSpy = props.onDeleteVehicle as ReturnType<typeof vi.fn>;

      // Drag ~70% of the track (max 212px) and lift — NOT the end, so the
      // old auto-race would have fired here; the new contract snaps back.
      fireEvent.pointerDown(knob, { clientX: 250 });
      fireEvent.pointerMove(knob, { clientX: 100 });
      expect(document.querySelector('.receipt-dtrack-gone')).toBeNull();
      fireEvent.pointerUp(knob, { clientX: 100 });

      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(deleteSpy).not.toHaveBeenCalled();
      expect((knob as HTMLElement).style.transform).toBe('translateX(0px)');
      const fill = document.querySelector('.receipt-dfill') as HTMLElement;
      expect(fill.style.transform).toBe('scaleX(0)');
    });

    it('delete: the finger itself reaching the end fires exactly once', async () => {
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_PAPER });
      mockSlideWidths();
      const knob = screen.getByRole('button', { name: DELETE_KNOB });
      const deleteSpy = props.onDeleteVehicle as ReturnType<typeof vi.fn>;

      // Drag to the very end of the track (~99% of 212px) and lift.
      fireEvent.pointerDown(knob, { clientX: 250 });
      fireEvent.pointerMove(knob, { clientX: 40 });
      fireEvent.pointerUp(knob, { clientX: 40 });

      // The slide keeps its space (fade-out only — no layout shift), the
      // knob flies out, and after the settle beat the delete fires once.
      await waitFor(() => {
        expect(deleteSpy).toHaveBeenCalledTimes(1);
      });
      expect(deleteSpy).toHaveBeenCalledWith(
        expect.objectContaining({ plateNumberRaw: '\u06335', status: 'inside' }),
      );
    });

    it('delete: lifting well before the end never fires — rubber-band snap back', async () => {
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_PAPER });
      mockSlideWidths();
      const knob = screen.getByRole('button', { name: DELETE_KNOB });
      const deleteSpy = props.onDeleteVehicle as ReturnType<typeof vi.fn>;

      fireEvent.pointerDown(knob, { clientX: 250 });
      fireEvent.pointerMove(knob, { clientX: 190 }); // ~28% of 212px
      fireEvent.pointerUp(knob, { clientX: 190 });

      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(deleteSpy).not.toHaveBeenCalled();
      // The knob snapped home and the fill drained.
      expect((knob as HTMLElement).style.transform).toBe('translateX(0px)');
      const fill = document.querySelector('.receipt-dfill') as HTMLElement;
      expect(fill.style.transform).toBe('scaleX(0)');
    });

    it('delete: dragging shreds the paper progressively and releasing early unshreds it', async () => {
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_PAPER });
      mockSlideWidths();
      const knob = screen.getByRole('button', { name: DELETE_KNOB });
      const deleteSpy = props.onDeleteVehicle as ReturnType<typeof vi.fn>;

      fireEvent.pointerDown(knob, { clientX: 250 });
      fireEvent.pointerMove(knob, { clientX: 150 }); // ~47% drag
      // The intact paper is swapped for shred strips while dragging.
      expect(document.querySelector('.receipt-shred-layer')).not.toBeNull();
      expect(document.querySelector('.receipt-paper-hidden')).not.toBeNull();

      fireEvent.pointerUp(knob, { clientX: 150 });
      // Releasing early unshreds: the strips leave and the intact paper returns.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(deleteSpy).not.toHaveBeenCalled();
      expect(document.querySelector('.receipt-shred-layer')).toBeNull();
      expect(document.querySelector('.receipt-paper-hidden')).toBeNull();
    });

    it('mutual exclusion: arming the paper folds the slide away; grabbing the knob cancels the arm', async () => {
      const { props } = await renderInsideReceipt();
      typePlateSa5();
      const paper = await screen.findByRole('button', { name: RECEIPT_PAPER });
      const deleteSpy = props.onDeleteVehicle as ReturnType<typeof vi.fn>;

      fireEvent.click(paper);
      expect(document.querySelector('.receipt-dtrack-gone')).not.toBeNull();

      // Grabbing the knob cancels the armed paper — both actions never
      // live at the same time.
      const knob = screen.getByRole('button', { name: DELETE_KNOB });
      fireEvent.pointerDown(knob, { clientX: 250 });
      expect(document.querySelector('.receipt-paper-armed')).toBeNull();
      expect(document.querySelector('.receipt-dtrack-gone')).toBeNull();
      fireEvent.pointerUp(knob, { clientX: 250 });
      await new Promise((resolve) => setTimeout(resolve, 600));
      expect(deleteSpy).not.toHaveBeenCalled();
    });

    it('leaves NO trace of the retired stamp seal — the flying paper is the confirmation (owner wind system)', async () => {
      render(<CheckoutReceipt
        vehicle={INSIDE_A}
        garage={{ id: 'garage-accessibility-test', hourlyRate: 10, overnightRate: 20 } as any}
        onConfirm={vi.fn()}
        onDelete={vi.fn()}
        isLoading={false}
        loadingType={null}
        coolDownMs={0}
      />);
      const paper = screen.getByRole('button', { name: RECEIPT_PAPER });
      fireEvent.click(paper);
      fireEvent.click(paper);

      expect(document.querySelector('.receipt-confirm-seal')).toBeNull();
      expect(document.querySelector('.receipt-confirm-overlay')).toBeNull();
      expect(document.querySelector('.receipt-confirmed')).toBeNull();
    });

    it('renders NO trace of the retired hold system (rings, rail, hold labels)', async () => {
      await renderInsideReceipt();
      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_PAPER });

      expect(document.querySelector('.receipt-ring-overlay')).toBeNull();
      expect(document.querySelector('.receipt-armable')).toBeNull();
      expect(document.querySelector('.receipt-stripes')).toBeNull();
      // The retired hold labels exist nowhere.
      expect(screen.queryByText('\u0627\u0633\u062a\u0645\u0631 \u0628\u0627\u0644\u0636\u063a\u0637')).toBeNull();
      expect(screen.queryByText('\u0627\u0636\u063a\u0637 \u0645\u0637\u0648\u0651\u0644\u0627\u064b \u0663 \u062b\u0648\u0627\u0646\u064d \u0644\u0644\u062e\u0631\u0648\u062c')).toBeNull();
      expect(screen.queryByText('\u0627\u0636\u063a\u0637 \u0645\u0637\u0648\u0651\u0644\u0627\u064b \u0665 \u062b\u0648\u0627\u0646\u064d \u0644\u062d\u0630\u0641 \u0627\u0644\u0633\u064a\u0627\u0631\u0629')).toBeNull();
      // The retired two-tap arm labels (the long variant was retired by the
      // 2026-12-17 simplification; the short one is the live hint) too.
      expect(screen.queryByText('\u0627\u0636\u063a\u0637 \u062a\u0627\u0646\u064a \u0641\u064a \u0623\u064a \u0645\u0643\u0627\u0646 \u0644\u0644\u062a\u0623\u0643\u064a\u062f')).toBeNull();
      expect(screen.queryByText('\u062a\u0623\u0643\u064a\u062f \u0627\u0644\u062d\u0630\u0641')).toBeNull();
    });
  });

  describe('package-model check-in buttons', () => {
    it('keeps the ساعة/مبيت buttons visible with no money context at all (the package model keeps none on the phone)', async () => {
      setNotebookForTests(createMemoryNotebookStorage());

      renderRegistrationCard({
        isInputFocused: true,
        garage: { id: 'garage-accessibility-test', hourlyRate: 10, overnightRate: 20 } as any,
      });
      typePlateSa5();

      await waitFor(() => expect(screen.getByRole('button', { name: /^ساعة/ })).toBeInTheDocument());
    });

    it.each([
      { hourlyRate: 10, overnightRate: 0, visible: /^ساعة/, hidden: /^مبيت/ },
      { hourlyRate: 0, overnightRate: 20, visible: /^مبيت/, hidden: /^ساعة/ },
      { hourlyRate: 10, overnightRate: 20, visible: /^ساعة/, hidden: null }
    ])('shows the check-in buttons for the entered rates', async ({ hourlyRate, overnightRate, visible, hidden }) => {
      renderRegistrationCard({
        isInputFocused: true,
        garage: { id: 'garage-accessibility-test', hourlyRate, overnightRate } as any,
      });
      typePlateSa5();

      await waitFor(() => expect(screen.getByRole('button', { name: visible })).toBeInTheDocument());
      if (hidden) expect(screen.queryByRole('button', { name: hidden })).not.toBeInTheDocument();
      if (hourlyRate > 0 && overnightRate > 0) {
        expect(screen.getByRole('button', { name: /^مبيت/ })).toBeInTheDocument();
      }
    });

    it('shows no zero-price check-in buttons when both rates are zero', async () => {
      renderRegistrationCard({
        isInputFocused: true,
        garage: { id: 'garage-accessibility-test', hourlyRate: 0, overnightRate: 0 } as any,
      });
      typePlateSa5();

      expect(await screen.findByText('لم تُحدّد تعريفة لهذا الجراج')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^ساعة/ })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /^مبيت/ })).not.toBeInTheDocument();
    });
  });
});
