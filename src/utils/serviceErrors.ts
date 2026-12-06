/**
 * Service-layer error wrapping (moved verbatim out of src/firebase.ts in the
 * Phase 1 PR 2 browser swap, 2026-12-06 — the module that used to host it no
 * longer exists). Wraps Worker/service failures in the user-facing Arabic
 * message the services have always thrown.
 */

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errorMessage = error instanceof Error ? error.message : String(error);
  const safeErrInfo = {
    error: errorMessage,
    operationType,
    path
  };
  console.error('Firestore Operation Error:', safeErrInfo);
  throw new Error(`خطأ في عملية قاعدة البيانات (${operationType}): ${errorMessage}`);
}
