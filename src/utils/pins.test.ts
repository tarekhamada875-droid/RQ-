import { afterEach, describe, expect, it, vi } from 'vitest';
import { generateSafePin } from './pins';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('generateSafePin fallback', () => {
  it('retries a colliding fallback PIN without looping in the random source', () => {
    let calls = 0;
    vi.stubGlobal('crypto', {
      getRandomValues: (buffer: Uint8Array) => {
        calls += 1;
        if (calls > 600) throw new Error('random source exhausted');
        buffer.fill(calls <= 501 ? 0 : 1);
        return buffer;
      }
    });

    const pin = generateSafePin(new Set(['01234', '10000']));

    expect(calls).toBeGreaterThan(0);
    expect(pin).toMatch(/^\d{5}$/);
    expect(pin).not.toBe('01234');
    expect(pin).not.toBe('10000');
  });

  it('throws instead of returning a duplicate when fallback candidates are exhausted', () => {
    let calls = 0;
    vi.stubGlobal('crypto', {
      getRandomValues: (buffer: Uint8Array) => {
        calls += 1;
        if (calls > 600) throw new Error('random source exhausted');
        buffer.fill(0);
        return buffer;
      }
    });

    expect(() => generateSafePin(new Set(['01234', '10000']))).toThrow('PIN_GENERATION_EXHAUSTED');
  });
});
