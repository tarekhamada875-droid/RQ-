export function sanitizeDelegateDoc<T extends Record<string, unknown>>(data: T): Omit<T, 'pin' | 'ownerPin' | 'adminPin' | 'pinHash'> {
  const sanitized = { ...data };
  delete sanitized.pin;
  delete sanitized.ownerPin;
  delete sanitized.adminPin;
  delete sanitized.pinHash;
  return sanitized;
}


export function safeDateMillis(val: unknown): number {
  if (!val) return 0;
  if (typeof val === 'object') {
    const like = val as { toMillis?: () => number; toDate?: () => Date };
    if (typeof like.toMillis === 'function') return like.toMillis();
    if (typeof like.toDate === 'function') return like.toDate().getTime();
  }
  if (val instanceof Date) return val.getTime();
  if (typeof val === 'number') return val;
  const d = new Date(val as string | number);
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}
