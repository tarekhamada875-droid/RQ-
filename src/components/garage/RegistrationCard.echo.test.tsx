import { createRef } from 'react';
import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ECHO_VEHICLE,
  INSIDE_VEHICLE,
  RECEIPT_PAPER,
  RegistrationCard,
  getKeyboardSpy,
  makeNotebookCar,
  renderRegistrationCard,
  seedNotebook,
  typePlateSa5,
} from './RegistrationCard.testUtils';

const keyboardSpy = getKeyboardSpy();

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
    // Background garage refreshes give the garage prop a new object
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
