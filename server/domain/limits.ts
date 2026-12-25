/**
 * Re-export shim: the canonical module moved to shared/domain/limits.ts
 * (local-first Phase 1) so the phone and the server run the same limits.
 * Existing server importers keep this path working unchanged.
 */
export * from '../../shared/domain/limits';
