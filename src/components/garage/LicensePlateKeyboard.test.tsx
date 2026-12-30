import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LicensePlateKeyboard } from './LicensePlateKeyboard';

describe('LicensePlateKeyboard interaction styling', () => {
  it('keeps selected-key color feedback without motion or shadows', () => {
    render(<LicensePlateKeyboard onKeyPress={vi.fn()} currentValue="أ" />);

    const selectedKey = screen.getByRole('button', { name: 'حرف أ' });
    expect(selectedKey.className).toContain('bg-[#12813C]');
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

  it('launches the key on release (pointerup) — owner request 2026-12-04', () => {
    const onKeyPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} currentValue="" />);

    fireEvent.pointerUp(screen.getByRole('button', { name: 'حرف ب' }));

    expect(onKeyPress).toHaveBeenCalledTimes(1);
    expect(onKeyPress).toHaveBeenCalledWith('ب', expect.anything());
  });

  it('never fires twice for one release (the click synthesized after pointerup is swallowed)', () => {
    const onKeyPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} currentValue="" />);

    const key = screen.getByRole('button', { name: 'حرف ب' });
    fireEvent.pointerUp(key);
    fireEvent.click(key); // browsers synthesize this right after pointerup

    expect(onKeyPress).toHaveBeenCalledTimes(1);
  });

  it('keeps click as the fallback path (keyboard activation Enter/Space, no PointerEvent)', () => {
    const onKeyPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} currentValue="" />);

    // A click with no preceding pointerup on this element (e.g. Enter/Space
    // on a focused key) must still fire the key exactly once.
    fireEvent.click(screen.getByRole('button', { name: 'حرف ب' }));

    expect(onKeyPress).toHaveBeenCalledTimes(1);
    expect(onKeyPress).toHaveBeenCalledWith('ب', expect.anything());
  });

  it('caps the letters half at 4 and reports blocked releases to the plate host', () => {
    const onKeyPress = vi.fn();
    const onBlockedPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} onBlockedPress={onBlockedPress} currentValue="سصطع" />);

    // 5th letter (one not already on the plate): blocked, reported — no keypress reaches the parent
    fireEvent.click(screen.getByRole('button', { name: 'حرف م' }));
    expect(onBlockedPress).toHaveBeenCalledWith('l');
    expect(onKeyPress).not.toHaveBeenCalled();
  });

  it('caps the numbers half at 4 and reports the 5th digit as a blocked release', () => {
    const onKeyPress = vi.fn();
    const onBlockedPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} onBlockedPress={onBlockedPress} currentValue="1234" />);

    fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));
    expect(onBlockedPress).toHaveBeenCalledWith('n');
    expect(onKeyPress).not.toHaveBeenCalled();
  });

  it('counts Arabic-Indic digits toward the number limit', () => {
    const onKeyPress = vi.fn();
    const onBlockedPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} onBlockedPress={onBlockedPress} currentValue="س١٢٣٤" />);

    fireEvent.click(screen.getByRole('button', { name: 'رقم ٥' }));

    expect(onBlockedPress).toHaveBeenCalledWith('n');
    expect(onKeyPress).not.toHaveBeenCalled();
  });

  it('does not count Arabic-Indic digits as letters', () => {
    const onKeyPress = vi.fn();
    const onBlockedPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} onBlockedPress={onBlockedPress} currentValue="سصط١٢" />);

    fireEvent.click(screen.getByRole('button', { name: 'حرف ع' }));

    expect(onKeyPress).toHaveBeenCalledWith('ع', expect.anything());
    expect(onBlockedPress).not.toHaveBeenCalled();
  });

  it('keeps blocked taps silent when no plate host listens (existing consumers)', () => {
    const onKeyPress = vi.fn();
    render(<LicensePlateKeyboard onKeyPress={onKeyPress} currentValue="سصطع" />);

    fireEvent.click(screen.getByRole('button', { name: 'حرف م' }));
    expect(onKeyPress).not.toHaveBeenCalled();
  });
});
