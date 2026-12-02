import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LicensePlateKeyboard } from './LicensePlateKeyboard';

describe('LicensePlateKeyboard interaction styling', () => {
  it('keeps selected-key color feedback without motion or shadows', () => {
    render(<LicensePlateKeyboard onKeyPress={vi.fn()} currentValue="أ" />);

    const selectedKey = screen.getByRole('button', { name: 'حرف أ' });
    expect(selectedKey.className).toContain('bg-emerald-600');
    expect(selectedKey.className).toContain('text-white');
    expect(selectedKey.className).not.toMatch(/transition-|scale-|shadow-/);
  });

  it('gives keys the tactile press (owner perf plan 2026-12-01) without animating paint', () => {
    render(<LicensePlateKeyboard onKeyPress={vi.fn()} currentValue="" />);

    const key = screen.getByRole('button', { name: 'حرف ب' });
    // The tactile press lives in the .tactile-press CSS class (transform-only
    // 110ms transition + scale3d press) — see gpuRenderingContract.test.ts.
    expect(key.className).toContain('tactile-press');
    // No Tailwind color/box-shadow transition utilities on keys.
    expect(key.className).not.toMatch(/transition-|scale-|shadow-/);
  });

  it('keeps press color feedback with an instant (non-animated) color change', () => {
    render(<LicensePlateKeyboard onKeyPress={vi.fn()} currentValue="" />);

    const key = screen.getByRole('button', { name: 'حرف ب' });
    expect(key.className).toContain('active:bg-slate-100');
    expect(key.className).toContain('dark:active:bg-slate-700');
    expect(key.className).not.toMatch(/transition-|scale-|shadow-/);
  });

  it('still sends the pressed character to the parent, with the key box as flight origin', () => {
    const onKeyPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} currentValue="" />);

    fireEvent.click(screen.getByRole('button', { name: 'حرف ب' }));

    expect(onKeyPress).toHaveBeenCalledTimes(1);
    expect(onKeyPress).toHaveBeenCalledWith('ب', expect.anything());
  });

  it('caps the letters half at 4 and reports blocked taps to the plate host', () => {
    const onKeyPress = vi.fn();
    const onBlockedPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} onBlockedPress={onBlockedPress} currentValue="سصطع" />);

    // 5th letter (one not already on the plate): blocked, reported — no keypress reaches the parent
    fireEvent.click(screen.getByRole('button', { name: 'حرف م' }));
    expect(onBlockedPress).toHaveBeenCalledWith('l');
    expect(onKeyPress).not.toHaveBeenCalled();
  });

  it('caps the numbers half at 4 and reports the 5th digit as a blocked tap', () => {
    const onKeyPress = vi.fn();
    const onBlockedPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} onBlockedPress={onBlockedPress} currentValue="1234" />);

    fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));
    expect(onBlockedPress).toHaveBeenCalledWith('n');
    expect(onKeyPress).not.toHaveBeenCalled();
  });

  it('keeps blocked taps silent when no plate host listens (existing consumers)', () => {
    const onKeyPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} currentValue="سصطع" />);

    fireEvent.click(screen.getByRole('button', { name: 'حرف م' }));
    expect(onKeyPress).not.toHaveBeenCalled();
  });
});
