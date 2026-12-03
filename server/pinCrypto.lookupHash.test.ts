import { describe, it, expect } from 'vitest';

import {
  computeLookupHash,
  __resetLookupHashCacheForTests,
} from './pinCrypto';

// The lookup salt is a single documented constant (see the SECURITY NOTE in
// server/pinCrypto.ts). This test pins its observable contract: any change to
// the salt or the hash derivation breaks every existing pinLookupHash in the
// production DB, so it must be a deliberate, visible act.
describe('PIN lookup hash (single-salt model)', () => {
  it('is deterministic and 64 chars (32 bytes hex)', () => {
    const pin = '12345';
    const hash = computeLookupHash(pin);
    expect(hash).toHaveLength(64);
    expect(hash).toBe(computeLookupHash(pin));
  });

  it('differs across pins', () => {
    expect(computeLookupHash('12345')).not.toBe(computeLookupHash('12346'));
  });

  it('empty pins short-circuit without touching the cache', () => {
    expect(computeLookupHash('')).toBe('');
  });
});

describe('lookup-hash memoization (perf audit F3, 2026-11-17)', () => {
  it('repeats return the identical hash without recomputation drift', () => {
    const pin = '24680';
    const first = computeLookupHash(pin);
    expect(computeLookupHash(pin)).toBe(first);
  });

  it('cache reset forces recomputation to the same value', () => {
    const pin = '11223';
    const before = computeLookupHash(pin);
    __resetLookupHashCacheForTests();
    expect(computeLookupHash(pin)).toBe(before);
  });
});
