/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider, useToast } from './toast';
import { soundManager } from '../utils/sounds';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function Probe({ onReady }: { onReady: (api: ReturnType<typeof useToast>) => void }) {
  const api = useToast();
  onReady(api);
  return null;
}

function renderProbe() {
  let api!: ReturnType<typeof useToast>;
  render(
    <ToastProvider>
      <Probe onReady={(x) => { api = x; }} />
    </ToastProvider>,
  );
  return api;
}

describe('toast big-moment flash (owner pick 2026-12-14, notification system ٤)', () => {
  it('flashes the full screen with a big icon and dismisses after the type lifetime', () => {
    vi.useFakeTimers();
    const api = renderProbe();

    act(() => {
      api.showToast('تم تسجيل الخروج بنجاح', 'success');
    });

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('تم تسجيل الخروج بنجاح');
    expect(alert.className).toContain('toast-flash');
    expect(alert.className).toContain('bg-[rgba(240,253,244,0.95)]');
    expect(alert.querySelector('.toast-flash-icon')).not.toBeNull();
    expect(alert.querySelector('.toast-flash-icon')?.className).toContain('bg-green-600');

    // Success is a quick blink: still visible at 1.1s, leaving at 1.2s.
    act(() => { vi.advanceTimersByTime(1100); });
    expect(screen.getByRole('alert')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(100); });
    expect(screen.getByRole('alert').className).toContain('toast-flash-leaving');
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('keeps error flashes longer than success (errors carry instructions to read)', () => {
    vi.useFakeTimers();
    const api = renderProbe();

    act(() => { api.showToast('فشل في حذف السيارة، جرب تاني', 'error'); });
    act(() => { vi.advanceTimersByTime(2000); });
    expect(screen.getByRole('alert')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(800); });
    expect(screen.getByRole('alert').className).toContain('toast-flash-leaving');
  });

  it('plays the error sound on error toasts only (audit finding 8: red = sound)', () => {
    vi.useFakeTimers();
    const playSpy = vi.spyOn(soundManager, 'play').mockImplementation(() => {});
    try {
      const api = renderProbe();
      act(() => { api.showToast('حصل خطأ', 'error'); });
      expect(playSpy).toHaveBeenCalledWith('error');

      playSpy.mockClear();
      act(() => { api.showToast('تم', 'success'); });
      act(() => { api.showToast('معلومة', 'info'); });
      expect(playSpy).not.toHaveBeenCalled();
    } finally {
      playSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('colors info blue and error red, each with its own backdrop tint', () => {
    vi.useFakeTimers();
    const api = renderProbe();

    act(() => { api.showToast('جاري حذف اللوحة...', 'info'); });
    let alert = screen.getByRole('alert');
    expect(alert.className).toContain('bg-[rgba(239,246,255,0.95)]');
    expect(alert.querySelector('.toast-flash-icon')?.className).toContain('bg-blue-600');

    act(() => { api.showToast('فشل في حذف السيارة، جرب تاني', 'error'); });
    alert = screen.getByRole('alert');
    expect(alert.className).toContain('bg-[rgba(254,242,242,0.95)]');
    expect(alert.querySelector('.toast-flash-icon')?.className).toContain('bg-red-600');
  });

  it('dismisses on tap through the exit animation without dying instantly', () => {
    vi.useFakeTimers();
    const api = renderProbe();

    act(() => { api.showToast('تم تسجيل الخروج بنجاح', 'success'); });
    const alert = screen.getByRole('alert');
    expect(alert.className).not.toContain('toast-flash-leaving');

    act(() => { fireEvent.click(alert); });
    expect(screen.getByRole('alert').className).toContain('toast-flash-leaving');
    act(() => { vi.advanceTimersByTime(200); });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a second toast during the first exit survives (fresh lifetime, no early removal)', () => {
    vi.useFakeTimers();
    const api = renderProbe();

    act(() => { api.showToast('أول إشعار', 'success'); });
    act(() => { vi.advanceTimersByTime(1200); });
    expect(screen.getByRole('alert').className).toContain('toast-flash-leaving');

    act(() => { api.showToast('تاني إشعار', 'error'); });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('تاني إشعار');
    expect(alert.className).not.toContain('toast-flash-leaving');

    // The old exit timer must not kill the fresh toast early (D8 audit).
    act(() => { vi.advanceTimersByTime(180); });
    expect(screen.getByRole('alert')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2800 - 180); });
    expect(screen.getByRole('alert').className).toContain('toast-flash-leaving');
  });
});
