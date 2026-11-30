import crypto from 'crypto';

export function createOperationId(scope: string, supplied?: string): string {
  const normalized = String(supplied || '').trim();
  if (normalized) return `op_${scope}_${normalized}`;
  return `op_${scope}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

export function nextOperationVersion(previous: unknown): number {
  const value = Number(previous);
  return Number.isInteger(value) && value >= 0 ? value + 1 : 1;
}

/**
 * The projection-delta machinery retired with the movement diary
 * (owner decision 2026-11-30, D5): createVehicleDelta fed the
 * projection_buckets organ (retired, #881) and then only rode as an
 * unread payload field on diary events. With diary events gone and no
 * reader of the field, the helper and its delta type are gone too.
 * The operation id/version primitives stay — they guard money mutations.
 */
