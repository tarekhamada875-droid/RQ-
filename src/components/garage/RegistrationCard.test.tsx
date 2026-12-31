import { createRef } from 'react';
import { act, fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DELETE_KNOB,
  DELETE_KNOB_ARIA,
  INSIDE_VEHICLE,
  RECEIPT_PAPER,
  RegistrationCard,
  getPlateText,
  makeNotebookCar,
  renderRegistrationCard,
  seedNotebook,
  typePlateSa5,
} from './RegistrationCard.testUtils';
import type { Vehicle } from '../../types';
import { createMemoryNotebookStorage } from '../../offline/memoryStorage';
import { setNotebookForTests } from '../../offline/notebookInstance';
import { PLATE_FLIGHT_MS } from './plateFlight';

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
