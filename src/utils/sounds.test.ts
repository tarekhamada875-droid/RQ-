/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The kalimba cue (owner prototype port, 2026-12-26) is tested on a FRESH
 * SoundManager per test (vi.resetModules + dynamic import) because the
 * singleton caches its AudioContext — one test proves the synthesis graph,
 * the other proves the graceful no-Web-Audio path.
 */

class FakeOscillator {
  type = '';
  frequency = { setValueAtTime: vi.fn() };
  connect = vi.fn();
  start = vi.fn();
  stop = vi.fn();
}

class FakeGain {
  gain = {
    setValueAtTime: vi.fn(),
    linearRampToValueAtTime: vi.fn(),
    exponentialRampToValueAtTime: vi.fn(),
  };
  connect = vi.fn();
}

const freshManager = async () => {
  vi.resetModules();
  const { soundManager } = await import('./sounds');
  return soundManager;
};

const stubAudioContext = () => {
  const oscillators: FakeOscillator[] = [];
  const gains: FakeGain[] = [];
  const ctx = {
    currentTime: 0,
    state: 'running',
    destination: {},
    resume: vi.fn(),
    createOscillator: vi.fn(() => {
      const osc = new FakeOscillator();
      oscillators.push(osc);
      return osc;
    }),
    createGain: vi.fn(() => {
      const gain = new FakeGain();
      gains.push(gain);
      return gain;
    }),
  };
  const Ctor = vi.fn(function () {
    return ctx;
  });
  (window as unknown as { AudioContext?: unknown }).AudioContext = Ctor;
  return { ctx, oscillators, gains, Ctor };
};

describe('soundManager kalimba cue (owner prototype port 2026-12-26)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    delete (window as unknown as { AudioContext?: unknown }).AudioContext;
    vi.useRealTimers();
  });

  it('synthesizes the prototype pluck: three triangle bodies + two sub-octave sines', async () => {
    const manager = await freshManager();
    const { oscillators } = stubAudioContext();

    manager.play('kalimba');
    vi.runAllTimers();

    // F5 + A5 + C6 bodies, plus the sub-octave sines under F5 and C6.
    expect(oscillators).toHaveLength(5);
    const bodies = oscillators.filter((osc) => osc.type === 'triangle');
    const subs = oscillators.filter((osc) => osc.type === 'sine');
    expect(bodies).toHaveLength(3);
    expect(subs).toHaveLength(2);
    const bodyFreqs = bodies.map((osc) => osc.frequency.setValueAtTime.mock.calls[0]?.[0]);
    expect(bodyFreqs).toEqual([698.46, 880, 1046.5]); // F5 → A5 → C6
    const subFreqs = subs.map((osc) => osc.frequency.setValueAtTime.mock.calls[0]?.[0]);
    expect(subFreqs).toEqual([698.46 * 0.5, 1046.5 * 0.5]);
    // Warm exponential decay (pluck), not the linear envelope of the alerts.
    for (const osc of oscillators) expect(osc.start).toHaveBeenCalledTimes(1);
  });

  it('stays silent instead of throwing when Web Audio is missing', async () => {
    const manager = await freshManager();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    manager.play('kalimba');
    expect(() => vi.runAllTimers()).not.toThrow();

    warn.mockRestore();
  });
});
