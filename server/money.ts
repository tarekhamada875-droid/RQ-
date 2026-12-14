/**
 * Re-export shim: the canonical module moved to shared/money.ts (local-first
 * Phase 1) so the phone and the server run the same parsing rules. Existing
 * server importers keep this path working unchanged.
 */
export * from '../shared/money';
