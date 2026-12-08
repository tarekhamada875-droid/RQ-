# Handoff: Firebase Erasure Plan — Corrected Sequence (2026-12-08)

Audience: the engineer (human or AI) continuing the "Drop Firebase, go all-Cloudflare"
erasure. This document corrects the sequencing of the 7-PR erasure plan proposed on
2026-12-08 and records the state at handoff. Read it together with
`docs/testing/MIGRATION-PLAN-FIREBASE-TO-CLOUDFLARE.md` (still the instructor for the
D1 backend) and `docs/testing/SESSION-HISTORY-2026-12-06.md` (settled contracts).

The owner has settled, non-negotiable constraints:

- Firebase is gone forever. No rollback path to Firebase will be re-introduced.
- Cloudflare only, Egypt-only deployment.
- Trial credits granted per new garage: **50** (not 100).

## State at handoff (verified 2026-12-08)

- D1 cutover is live: `DATA_BACKEND=d1`, Worker version `1.0.1-d1-cutover`.
  D1 database `rq`, id `bf48206b-90c7-46e8-b160-8e24dc747965`.
- Production bug fixes merged: #1026 (trial banner 50), #1027 (check-pin-availability
  answers from D1), #1028 + #1029 + #1030 (financial rate limiter).
- The financial rate limiter is **one** implementation:
  `server/db/repos/rateLimits.ts` — `consumeFinancialRateLimit` does a single atomic
  upsert (`INSERT ... ON CONFLICT ... RETURNING count`). Window: 30 requests / 60s.
  Semantics: **fail-open** — no D1 binding or D1 error → log and let the request
  through. Never reintroduce a 503 `RATE_LIMITER_UNAVAILABLE` from limiter
  infrastructure failure; that was the production bug.
- Per-request `initializeFirebaseAdmin(c.env)` middleware call and the cron's
  Firestore fallback are already deleted (#1029). Do not redo this.
- Nightly TTL cleanup (`runNightlyTtlCleanupD1`) already includes
  `deleteExpiredRateLimits`.
- `src/` (browser) has **zero** `firebase` imports. The claim that "Firebase Auth is
  in the browser bundle" was wrong; only `vite.config.ts` manualChunks tripwire
  branches remain there.

## Owner actions still owed (block PR 6 of any erasure plan)

1. Owner retries garage creation in production (previous blockers fixed by
   #1027/#1028/#1029/#1030).
2. **Fresh-start wipe must be re-run**: `migration-cutover.yml` with
   `fresh_start=true`. An earlier run (47991731932) executed before the wipe-regex fix
   (#1022) and wiped 0 tables — leftover full-import data is still in D1 alongside the
   40 fresh lockbox rows. Until this run succeeds, **the frozen Firestore data is the
   only backup of pre-flip history**. Therefore:

> **Do not delete or archive any migration tooling (workflow `migration-cutover.yml`,
> `scripts/export-firestore.ts`, `scripts/import-to-d1.ts`, `scripts/reconcile.ts`,
> `scripts/verify-fresh-start.ts`) until the owner confirms the fresh-start run
> succeeded.** This overrides any earlier sequencing.

## Corrected PR sequence

One bounded change per PR, fresh branch from updated `main`, local gate before every
push (`npx tsc --noEmit`, `npm test` — only `server/processTree.test.ts` may fail,
sandbox-only; `npm run build`, `git diff --check`). Auto-merge workflow merges green
PRs; never run merge commands. Production Gate expects `WORKER_VERSION =
1.0.1-d1-cutover`. The repo is PUBLIC — Actions logs are world-readable; never print
PII (phones, names, PINs).

1. **Delete fs fallback branches across server files** (~38 files still import
   `firebaseAdmin`). This MUST come before any SDK file deletion or the build breaks.
   Work in small batches (route area per PR). After a branch is deleted, the
   `resolveDataBackend` dispatch that guarded it simplifies too.
2. **Then delete the SDK files**: `server/firebaseAdmin.ts`,
   `server/firebaseWorkerAdmin.ts` (+ its tests), `server/firestorePagination.ts`,
   `server/workerTestFirestore.ts`, and the build alias in
   `tools/build-cloudflare.mjs`. Update the dual-backend parity harness accordingly —
   D1-only fixtures may remain.
3. **vite.config.ts tidy**: remove the firebase manualChunks tripwire branches. Verify
   with `grep -r firebase src/` first (expected: zero matches).
4. **CI/tests**: delete `tools/firestore-rules-security.test.mjs`, the `test:rules`
   script, the Java 21 emulator setup in `production-gate.yml`, and the firebase
   devDependencies.
5. **Config files + env vars**: delete `.firebaserc`, `firebase.json`,
   `firestore.rules`, `firestore.indexes.json`, `firebase-applet-config.json`,
   `firebase-applet-preview-config.json`; remove `FIREBASE_*` from both wrangler
   configs and `.env.example`. Note: Firebase web API keys are public identifiers by
   design, not secrets — this is hygiene, not an incident.
6. **Migration tooling archive** — **BLOCKED until the fresh-start wipe is confirmed
   done** (see above). Then delete the workflow + 4 scripts.
7. **Docs**: README.md, AGENTS.md, CONTRIBUTING.md, docs/ — remove Firebase references
   and record the D1-only architecture.

## D1 traps (from the migration plan, still in force)

- D1 has no interactive transactions. Replace `runTransaction` patterns with
  sequential idempotent statements; idempotency claims (INSERT with PK conflict) are
  the concurrency guard; prefer atomic upserts (`ON CONFLICT ... RETURNING`).
- The money model must behave identically after any change — the existing tests encode
  the owner's business rules. If a test contradicts a port, the port is wrong.
- Keep test parity tooling honest: if a fs path is deleted, delete its fixture, not
  the assertion.
