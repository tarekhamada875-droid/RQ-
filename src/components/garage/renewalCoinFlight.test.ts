/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildCoinPathKeyframes,
  launchRenewalCoinFlight,
  RENEWAL_COIN_COUNT,
  RENEWAL_COIN_FLIGHT_MS,
  RENEWAL_COIN_STAGGER_MS,
  sweepAllRenewalCoins,
  type FlightRect,
} from './renewalCoinFlight';

const rect = (top: number, left: number): FlightRect => ({ top, left, width: 40, height: 24 });

const pathPoint = (kf: Keyframe): { x: number; y: number } => {
  const match = String(kf.transform).match(/translate3d\((-?[\d.]+)px,(-?[\d.]+)px,0\)/);
  expect(match).not.toBeNull();
  return { x: Number(match![1]), y: Number(match![2]) };
};

const stubAnimate = (): ReturnType<typeof vi.fn> => {
  const animateStub = vi.fn(() => ({ cancel: vi.fn(), onfinish: null, oncancel: null }));
  (HTMLElement.prototype as unknown as { animate?: unknown }).animate = animateStub;
  return animateStub;
};

const restoreAnimate = () => {
  delete (HTMLElement.prototype as unknown as { animate?: unknown }).animate;
};

describe('renewalCoinFlight (owner prototype port 2026-12-26)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    sweepAllRenewalCoins();
    vi.useRealTimers();
    restoreAnimate();
  });

  it('samples each coin path as a transform-only Bézier from source center to target center', () => {
    const center = buildCoinPathKeyframes(100, 100, 100, 400, 2);
    const outer = buildCoinPathKeyframes(100, 100, 100, 400, 0);

    expect(center).toHaveLength(13); // 12 samples + endpoints
    const start = pathPoint(center[0]);
    const end = pathPoint(center[center.length - 1]);
    // Source/target centers minus half the 30px coin.
    expect(start).toEqual({ x: 85, y: 85 });
    expect(end).toEqual({ x: 85, y: 385 });

    // Every keyframe is a translate3d — no layout properties anywhere.
    for (const kf of [...center, ...outer]) {
      expect(String(kf.transform)).toMatch(/^translate3d\(-?[\d.]+px,-?[\d.]+px,0\)$/);
    }

    // The center coin rides the straight line; the arc bows ABOVE it
    // (smaller y at mid-path); the outer coin fans sideways.
    const mid = pathPoint(center[6]);
    expect(mid.x).toBe(85);
    expect(mid.y).toBeLessThan((85 + 385) / 2);
    expect(pathPoint(outer[6]).x).toBeLessThan(85);

    // Opacity: hidden at launch, visible mid-flight, faded at landing.
    expect(center[0].opacity).toBe(0);
    expect(center[3].opacity).toBe(1);
    expect(center[center.length - 1].opacity).toBe(0);
  });

  it('stagger-lands 5 coins and resolves landed on the final beat', () => {
    const animateStub = stubAnimate();
    const beats: number[] = [];
    const handle = launchRenewalCoinFlight({
      source: rect(0, 0),
      target: rect(300, 200),
      onBeat: (n) => beats.push(n),
    });

    expect(handle).not.toBeNull();
    expect(beats).toEqual([0]);
    expect(animateStub).toHaveBeenCalledTimes(RENEWAL_COIN_COUNT);
    expect(document.querySelectorAll('[data-rq-flight="renewal-coin"]')).toHaveLength(RENEWAL_COIN_COUNT);

    vi.advanceTimersByTime(RENEWAL_COIN_FLIGHT_MS);
    expect(beats).toEqual([0, 1]);

    vi.advanceTimersByTime(RENEWAL_COIN_STAGGER_MS * (RENEWAL_COIN_COUNT - 1));
    expect(beats).toEqual([0, 1, 2, 3, 4, RENEWAL_COIN_COUNT]);

    return handle!.landed.then(() => {
      // The final beat swept the flight: every pooled coin is parked off-screen.
      const coins = document.querySelectorAll<HTMLElement>('[data-rq-flight="renewal-coin"]');
      expect(coins).toHaveLength(RENEWAL_COIN_COUNT);
      for (const coin of coins) {
        expect(coin.style.opacity).toBe('0');
        expect(coin.style.transform).toContain('-9999px');
      }
    });
  });

  it('sweeping mid-flight stops future beats and still resolves landed', () => {
    stubAnimate();
    const beats: number[] = [];
    const handle = launchRenewalCoinFlight({
      source: rect(0, 0),
      target: rect(300, 200),
      onBeat: (n) => beats.push(n),
    });

    vi.advanceTimersByTime(RENEWAL_COIN_FLIGHT_MS);
    expect(beats).toEqual([0, 1]);

    handle!.sweep();
    vi.advanceTimersByTime(10_000);
    expect(beats).toEqual([0, 1]);

    return handle!.landed;
  });

  it('relaunching sweeps the previous flight so taps never stack coins', () => {
    stubAnimate();
    const firstBeats: number[] = [];
    const secondBeats: number[] = [];
    const first = launchRenewalCoinFlight({ source: rect(0, 0), target: rect(300, 200), onBeat: (n) => firstBeats.push(n) });

    vi.advanceTimersByTime(RENEWAL_COIN_FLIGHT_MS);
    expect(firstBeats).toEqual([0, 1]);

    const second = launchRenewalCoinFlight({ source: rect(10, 10), target: rect(310, 210), onBeat: (n) => secondBeats.push(n) });
    vi.advanceTimersByTime(10_000);

    expect(firstBeats).toEqual([0, 1]); // the swept run never finished its beats
    expect(secondBeats).toEqual([0, 1, 2, 3, 4, RENEWAL_COIN_COUNT]);
    return Promise.all([first!.landed, second!.landed]);
  });

  it('returns null and touches no DOM when Web Animations are unavailable', () => {
    restoreAnimate(); // force the no-WAAPI path regardless of the jsdom build
    const beats: number[] = [];
    // The pool persists across tests in this file, so assert that no NEW
    // coin node appears rather than an absolute zero.
    const coinsBefore = document.querySelectorAll('[data-rq-flight="renewal-coin"]').length;
    const handle = launchRenewalCoinFlight({
      source: rect(0, 0),
      target: rect(300, 200),
      onBeat: (n) => beats.push(n),
    });

    expect(handle).toBeNull();
    expect(beats).toEqual([]);
    expect(document.querySelectorAll('[data-rq-flight="renewal-coin"]').length).toBe(coinsBefore);
  });
});
