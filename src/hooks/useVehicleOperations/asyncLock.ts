/**
 * Module-level async operation lock — one in-flight operation per key
 * (e.g. `checkin-{garageId}-{plate}`); a concurrent duplicate intent is
 * rejected. Split from useVehicleOperations.ts (F1, pure move).
 */
const pendingOperations = new Set<string>();

export function withAsyncLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  if (pendingOperations.has(key)) {
    return Promise.reject(new Error('Operation already in progress'));
  }
  pendingOperations.add(key);
  return fn().finally(() => {
    pendingOperations.delete(key);
  });
}
