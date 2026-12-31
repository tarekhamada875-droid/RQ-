import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CheckoutReceipt,
  DELETE_KNOB,
  RECEIPT_PAPER,
  makeNotebookCar,
  renderRegistrationCard,
  seedNotebook,
  typePlateSa5,
} from './RegistrationCard.testUtils';
import type { Vehicle } from '../../types';
import './RegistrationCard.flyToPlate.testUtils';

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
