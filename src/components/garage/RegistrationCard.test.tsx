import { createRef, memo } from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegistrationCard } from './RegistrationCard';
import type { Vehicle } from '../../types';

vi.mock('../../utils/ThemeContext', () => ({
  useTheme: () => ({ theme: 'light' }),
}));

// PERF (owner plan 2026-12-01): render-count probe around the REAL keyboard.
// The probe is memo-wrapped so it bails out under exactly the same condition
// the real memoized LicensePlateKeyboard bails out (identical props) — i.e. it
// observes whether RegistrationCard keeps the keyboard's props referentially
// stable across background re-renders (garage snapshots, echo churn).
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
  return { garageService: _svc, garageDeletionService: _svc, vehicleService: _svc, delegateService: _svc, adminService: _svc, authService: _svc };
});

const INSIDE_VEHICLE: Vehicle = {
  id: 'س5',
  plateNumber: 'س 5',
  plateNumberRaw: 'س5',
  entryTime: new Date() as any,
  type: 'hourly',
  garageId: 'garage-accessibility-test',
  status: 'inside',
} as any;

// CheckoutReceipt strings (in-place receipt, owner pick C 2026-12-05).
// Receipt v2 (owner pick 13): one checkout button — first tap arms it
// (بدء تأكيد خروج السيارة), second tap confirms (تأكيد خروج السيارة <plate>).
const RECEIPT_ARROW = '\u0628\u062f\u0621 \u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629';
const RECEIPT_CONFIRM_RE = /\u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629/;
// Armed state only — anchored so it cannot match the unarmed
// "\u0628\u062f\u0621 \u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c \u0627\u0644\u0633\u064a\u0627\u0631\u0629" label.
const RECEIPT_ARMED_RE = /^\u062a\u0623\u0643\u064a\u062f \u062e\u0631\u0648\u062c/;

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
const getPlateText = () => {
  const plateDisplay = screen.getByRole('textbox', { name: 'رقم لوحة السيارة' });
  return plateDisplay.textContent || '';
};

const typePlateSa5 = () => {
  fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
  fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));
  return getPlateText();
};

describe('RegistrationCard accessible plate input', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    // Default: the garage has never seen this plate (no doc).
    serviceMocks.getVehicleDocOnce.mockResolvedValue(null);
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
});

describe('RegistrationCard already-inside mode (server lookup, PR2 2026-11-23)', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    serviceMocks.getVehicleDocOnce.mockReset();
    serviceMocks.getVehicleDocOnce.mockResolvedValue(null);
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

  it('shows the checkout receipt when the server says the typed plate is inside', async () => {
    const onConfirmCheckOut = vi.fn();
    serviceMocks.getVehicleDocOnce.mockResolvedValue(INSIDE_VEHICLE);
    renderRegistrationCard({ isInputFocused: true, onConfirmCheckOut, receiptCoolDownMs: 0 });

    typePlateSa5();

    // The lookup is debounced 250ms, then the in-place receipt renders
    // (option C: the receipt replaces the red-button strip, no modal detour).
    await screen.findByRole('button', { name: RECEIPT_ARROW });
    // The lookup hit the server exactly once with the normalized plate.
    expect(serviceMocks.getVehicleDocOnce).toHaveBeenCalledWith('garage-accessibility-test', '\u06335');

    // Two-step confirm gesture, same as the old modal: tap an arrow,
    // then the grown confirm button.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECEIPT_ARROW }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECEIPT_CONFIRM_RE }));
    });
    expect(onConfirmCheckOut).toHaveBeenCalledWith(INSIDE_VEHICLE);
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
    serviceMocks.getVehicleDocOnce.mockResolvedValue(graceVehicle);
    renderRegistrationCard({ isInputFocused: true, onConfirmCheckOut, receiptCoolDownMs: 0 });

    typePlateSa5();

    // The delete exit is present…
    expect(await screen.findByRole('button', { name: '\u062d\u0630\u0641 \u0627\u0644\u0639\u0631\u0628\u064a\u0629 (\u062f\u062e\u0648\u0644 \u063a\u0644\u0637)' })).toBeInTheDocument();
    // …but no checkout button exists to mistap at a 0 price.
    expect(screen.queryByRole('button', { name: RECEIPT_ARROW })).toBeNull();
    expect(screen.queryByText('\u062e\u0631\u0648\u062c')).toBeNull();
    expect(onConfirmCheckOut).not.toHaveBeenCalled();
  });

  it('shows the ساعة/مبيت buttons when the server has no inside car for the typed plate', async () => {
    renderRegistrationCard({ isInputFocused: true });

    typePlateSa5();

    await waitFor(() => {
      expect(serviceMocks.getVehicleDocOnce).toHaveBeenCalled();
    });
    // No doc for this plate → check-in buttons stay (never the red button).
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
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    serviceMocks.getVehicleDocOnce.mockReset();
    serviceMocks.getVehicleDocOnce.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('shows the checkout receipt on the keystroke itself when the plate is locally known \u2014 with no server read before it', async () => {
    const onConfirmCheckOut = vi.fn();
    // The server verification agrees with the echo (the car really is inside).
    serviceMocks.getVehicleDocOnce.mockResolvedValue(INSIDE_VEHICLE);
    renderRegistrationCard({
      isInputFocused: true,
      onConfirmCheckOut,
      knownInsideVehicles: [ECHO_VEHICLE],
      receiptCoolDownMs: 0,
    });

    typePlateSa5();

    // Same beat as the keystroke \u2014 synchronous, no waitFor, no debounce,
    // no network wait.
    expect(screen.getByRole('button', { name: RECEIPT_ARROW })).toBeInTheDocument();
    // Zero reads were needed to produce the instant receipt.
    expect(serviceMocks.getVehicleDocOnce).not.toHaveBeenCalled();

    // The debounced server verification still runs afterwards for the same
    // plate (authoritative correction pass \u2014 read count unchanged vs before).
    await waitFor(() => {
      expect(serviceMocks.getVehicleDocOnce).toHaveBeenCalledWith('garage-accessibility-test', '\u06335');
    });
    // The server agrees \u2014 the receipt persists (now backed by the real doc).
    expect(screen.getByRole('button', { name: RECEIPT_ARROW })).toBeInTheDocument();

    // The checkout intent goes through the two-step gesture and carries
    // the authoritative vehicle doc.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECEIPT_ARROW }));
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECEIPT_CONFIRM_RE }));
    });
    expect(onConfirmCheckOut).toHaveBeenCalledWith(INSIDE_VEHICLE);
  });

  it('swallows the reflex tap right after the receipt appears (owner report 2026-12-05)', async () => {
    // The receipt replaces the keypad strip exactly where the typing finger
    // rests, so the first tap must be inert: the 700ms tap-guard eats it.
    const onConfirmCheckOut = vi.fn();
    serviceMocks.getVehicleDocOnce.mockResolvedValue(INSIDE_VEHICLE);
    renderRegistrationCard({ isInputFocused: true, onConfirmCheckOut });

    typePlateSa5();
    await screen.findByRole('button', { name: RECEIPT_ARROW });

    // Reflex tap the instant the receipt appears \u2014 swallowed, not armed.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECEIPT_ARROW }));
    });
    expect(screen.queryByRole('button', { name: RECEIPT_ARMED_RE })).toBeNull();

    // After the guard lifts, the same tap arms the button (two-step).
    await new Promise((resolve) => setTimeout(resolve, 800));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: RECEIPT_ARROW }));
    });
    expect(screen.getByRole('button', { name: RECEIPT_ARMED_RE })).toBeInTheDocument();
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
    expect(screen.getByRole('button', { name: RECEIPT_ARROW })).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: RECEIPT_ARROW })).toBeNull();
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
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    serviceMocks.getVehicleDocOnce.mockResolvedValue(null);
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

  // AUDIT (owner request 2026-12-02): unmounting the card mid-flight (garage
  // switch, logout) must cancel every tracked Web Animation — no onfinish
  // closure may run against detached DOM or dead state after teardown.
  describe('unmount teardown (audit 2026-12-02)', () => {
    const fakeAnims: Array<{ cancel: ReturnType<typeof vi.fn> }> = [];

    beforeEach(() => {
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

  // ── PR O: exclusive armed state + no stripes ──────────────────────────
  describe('PR O — exclusive armed state (one-armed-at-a-time)', () => {
    const INSIDE_A: Vehicle = {
      id: 'س5',
      plateNumber: 'س 5',
      plateNumberRaw: 'س5',
      entryTime: '2026-11-30T18:00:00.000Z' as any,
      type: 'hourly',
      garageId: 'garage-accessibility-test',
      status: 'inside',
      enteredByEntityId: 'garage-accessibility-test',
      enteredByRole: 'garage',
    } as any;

    const INSIDE_B: Vehicle = {
      id: 'م7',
      plateNumber: 'م 7',
      plateNumberRaw: 'م7',
      entryTime: '2026-11-30T19:00:00.000Z' as any,
      type: 'hourly',
      garageId: 'garage-accessibility-test',
      status: 'inside',
      enteredByEntityId: 'garage-accessibility-test',
      enteredByRole: 'garage',
    } as any;

    beforeEach(() => {
      vi.stubGlobal('ResizeObserver', class {
        observe() {}
        unobserve() {}
        disconnect() {}
      });
      serviceMocks.getVehicleDocOnce.mockResolvedValue(null);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('arming checkout on car B disarms car A (exclusive armed state)', async () => {
      // Start with car A inside.
      renderRegistrationCard({
        isInputFocused: true,
        knownInsideVehicles: [INSIDE_A, INSIDE_B],
        receiptCoolDownMs: 0,
      });

      // Type plate A → receipt A appears.
      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_ARROW });

      // Arm checkout on A.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: RECEIPT_ARROW }));
      });
      expect(screen.getByRole('button', { name: RECEIPT_ARMED_RE })).toBeInTheDocument();

      // Now type plate B → receipt B replaces A. The armed state from A
      // was cleared (the receipt's vehicle.id changed → useEffect clears).
      fireEvent.click(screen.getByRole('button', { name: 'حذف آخر حرف' }));
      // Wait for the receipt to disappear (the old vehicle is gone).
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: RECEIPT_ARMED_RE })).toBeNull();
      });
    });

    it('arming delete on the same receipt disarms checkout (action switch)', async () => {
      renderRegistrationCard({
        isInputFocused: true,
        knownInsideVehicles: [INSIDE_A],
        receiptCoolDownMs: 0,
      });

      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_ARROW });

      // Arm checkout.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: RECEIPT_ARROW }));
      });
      expect(screen.getByRole('button', { name: RECEIPT_ARMED_RE })).toBeInTheDocument();

      // Arm delete — checkout must disarm.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'حذف العربية (دخول غلط)' }));
      });

      // Checkout button is no longer armed (back to RECEIPT_ARROW).
      expect(screen.getByRole('button', { name: RECEIPT_ARROW })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: RECEIPT_ARMED_RE })).toBeNull();
      // Delete button shows the armed label.
      expect(screen.getByText(DELETE_ARMED_LABEL_TEST)).toBeInTheDocument();
    });

    it('renders NO .receipt-stripes, shows ring overlay when armed, removes it when disarmed (PR O/O2)', async () => {
      renderRegistrationCard({
        isInputFocused: true,
        knownInsideVehicles: [INSIDE_A],
        receiptCoolDownMs: 0,
      });

      typePlateSa5();
      await screen.findByRole('button', { name: RECEIPT_ARROW });

      // No stripes ever.
      expect(document.querySelector('.receipt-stripes')).toBeNull();

      // Arm checkout → ring overlay appears with the fill animation.
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: RECEIPT_ARROW }));
      });

      const ringRect = document.querySelector('.receipt-ring-overlay rect');
      expect(ringRect).not.toBeNull();
      expect(ringRect?.getAttribute('pathLength')).toBe('1');
      expect(ringRect?.getAttribute('stroke')).toBe('#d97706');
      expect(ringRect?.getAttribute('vector-effect')).toBe('non-scaling-stroke');
      // No inline transition remains on the rect (PR O2 fix).
      expect(ringRect?.getAttribute('style')).toBeNull();

      // Arm delete → ring overlay removed (checkout disarmed).
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'حذف العربية (دخول غلط)' }));
      });

      expect(document.querySelector('.receipt-ring-overlay')).toBeNull();
    });
  });
});

const DELETE_ARMED_LABEL_TEST = '\u062a\u0623\u0643\u064a\u062f \u0627\u0644\u062d\u0630\u0641';
