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
