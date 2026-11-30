import { describe, expect, it } from 'vitest';
import { createOperationId, nextOperationVersion } from './deltaProjection';

describe('delta projection primitives', () => {
  it('creates stable scoped operation IDs when a client key is supplied', () => {
    expect(createOperationId('garage-1', 'client-42')).toBe('op_garage-1_client-42');
    expect(createOperationId('garage-1', 'client-42')).toBe(createOperationId('garage-1', 'client-42'));
  });

  it('increments only valid non-negative integer operation versions', () => {
    expect(nextOperationVersion(4)).toBe(5);
    expect(nextOperationVersion(undefined)).toBe(1);
    expect(nextOperationVersion('invalid')).toBe(1);
  });
});
