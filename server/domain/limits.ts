/**
 * Re-export shim: the canonical module moved to shared/domain/limits.ts
 * (local-first Phase 1) so the phone and the server run the same limits.
 * Existing server importers keep this path working unchanged; the parity
 * test still asserts the client mirror in src/utils/limits.ts stays equal.
 */
export * from '../../shared/domain/limits';
