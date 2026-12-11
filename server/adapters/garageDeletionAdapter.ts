import {
  type GarageDeletionGarageState,
  type GarageDeletionJobState
} from '../domain/garageDeletion';

export type LegacyGarageDeletionRecord = Readonly<Record<string, unknown>>;

export type GarageDeletionClaim =
  | { readonly kind: 'forbidden' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'already_deleted' }
  | { readonly kind: 'in_progress' }
  | { readonly kind: 'rate_limited'; readonly retryAfterSeconds: number }
  | {
      readonly kind: 'claimed';
      readonly garageName: string;
      readonly claimToken: string;
      readonly processedRecords: number;
    };

export interface GarageDeletionRateLimit {
  readonly actorKey: string;
  readonly collection: string;
}

export function garageDocumentToDeletionState(document: LegacyGarageDeletionRecord | null): GarageDeletionGarageState {
  return {
    exists: document !== null,
    name: typeof document?.name === 'string' ? document.name : '',
  };
}

export function deletionJobDocumentToState(document: LegacyGarageDeletionRecord | null): GarageDeletionJobState {
  if (!document) return { exists: false };
  return {
    exists: true,
    ...(typeof document.status === 'string' ? { status: document.status } : {}),
    ...(typeof document.garageName === 'string' ? { garageName: document.garageName } : {}),
    ...(document.updatedAt !== undefined ? { updatedAt: document.updatedAt } : {}),
    ...(document.leaseExpiresAt !== undefined ? { leaseExpiresAt: document.leaseExpiresAt } : {}),
  };
}
