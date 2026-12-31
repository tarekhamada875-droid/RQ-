import { fireEvent, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderRegistrationCard } from './RegistrationCard.testUtils';
import { getSlot } from './RegistrationCard.flyToPlate.testUtils';

describe('RegistrationCard fly-to-plate slots (owner spec 2026-12-02)', () => {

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

  it('highlights the plate as ready (brand green border) once it has 1+ digit and 1+ letter', () => {
    renderRegistrationCard({ isInputFocused: true });

    const plateDisplay = screen.getByRole('textbox', { name: 'رقم لوحة السيارة' });
    expect(plateDisplay.className).toContain('border-slate-900');
    expect(plateDisplay.className).not.toContain('border-[#12813C]');

    fireEvent.click(screen.getByRole('button', { name: 'حرف س' }));
    fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));

    expect(plateDisplay.className).toContain('border-[#12813C]');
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
});
