/**
 * Flag tests (Phase 4b, the flip): default ON, kill switch via '0'.
 * Every garage is local-first now (package model) — there is no scope gate.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { isLocalFirstEnabled, setLocalFirstEnabled } from './flag';

describe('local-first flag', () => {
  beforeEach(() => {
    localStorage.removeItem('rq_local_first');
  });

  it('defaults ON when nothing is stored', () => {
    expect(isLocalFirstEnabled()).toBe(true);
  });

  it('kill switch forces OFF; clearing returns to ON', () => {
    setLocalFirstEnabled(false);
    expect(localStorage.getItem('rq_local_first')).toBe('0');
    expect(isLocalFirstEnabled()).toBe(false);

    setLocalFirstEnabled(true);
    expect(localStorage.getItem('rq_local_first')).toBeNull();
    expect(isLocalFirstEnabled()).toBe(true);
  });
});
