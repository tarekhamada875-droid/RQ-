import crypto from 'crypto';

export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

function stableValue(value: any): any {
  if (Array.isArray(value)) return value.map(stableValue);
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().reduce((out, key) => {
      out[key] = stableValue(value[key]);
      return out;
    }, {} as Record<string, any>);
  }
  return value;
}

export function createRequestFingerprint(value: unknown): string {
  return crypto.createHash('sha256').update(JSON.stringify(stableValue(value))).digest('hex');
}

// Composite key so the same raw client key can never collide across
// endpoints or actors.
export function scopedIdempotencyId(idempotencyKey: string, endpoint: string, actorUid?: string): string {
  const raw = `${endpoint}:${actorUid || 'system'}:${idempotencyKey}`;
  return crypto.createHash('sha256').update(raw).digest('hex');
}
