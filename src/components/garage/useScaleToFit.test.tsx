/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { fitScale, useScaleToFit } from './useScaleToFit';

describe('fitScale', () => {
  it('keeps scale 1 when the content fits the available height', () => {
    expect(fitScale(300, 250)).toBe(1);
    expect(fitScale(250, 250)).toBe(1);
    expect(fitScale(400, 100)).toBe(1);
  });

  it('scales down only when the content exceeds the available height', () => {
    expect(fitScale(200, 250)).toBe(0.8);
    expect(fitScale(100, 250)).toBe(0.4);
  });

  it('returns 1 when either size is not measurable yet', () => {
    expect(fitScale(0, 250)).toBe(1);
    expect(fitScale(200, 0)).toBe(1);
    expect(fitScale(-1, 250)).toBe(1);
  });
});

describe('useScaleToFit', () => {
  const observers: { callback: () => void }[] = [];

  beforeEach(() => {
    observers.length = 0;
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) {
        this.callback = callback;
        observers.push(this);
      }
      callback: () => void;
      observe() {}
      unobserve() {}
      disconnect() {}
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const Probe = () => {
    const { outerRef, innerRef } = useScaleToFit();
    return (
      <div ref={outerRef} data-testid="outer">
        <div ref={innerRef} data-testid="inner" />
      </div>
    );
  };

  it('scales the inner content down to fit and back to full size when it fits', () => {
    render(<Probe />);
    const outer = screen.getByTestId('outer');
    const inner = screen.getByTestId('inner');
    expect(observers).toHaveLength(1);

    Object.defineProperty(outer, 'clientHeight', { value: 200, configurable: true });
    Object.defineProperty(inner, 'offsetHeight', { value: 250, configurable: true });
    observers[0].callback();
    expect(inner.style.transform).toBe('scale(0.8)');

    Object.defineProperty(outer, 'clientHeight', { value: 300, configurable: true });
    observers[0].callback();
    expect(inner.style.transform).toBe('');
  });

  it('disconnects the observer on unmount', () => {
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor() {}
      observe() {}
      unobserve() {}
      disconnect = disconnect;
    });
    const { unmount } = render(<Probe />);
    unmount();
    expect(disconnect).toHaveBeenCalledTimes(1);
  });
});
