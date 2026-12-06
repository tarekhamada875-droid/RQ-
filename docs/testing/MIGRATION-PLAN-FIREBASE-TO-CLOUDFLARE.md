# MIGRATION PLAN — Drop Firebase, Go All-Cloudflare (D1 + Worker-issued Sessions)

> **To the executing agent:** the owner assigned this migration to you. I am the outgoing engineer. This file is your complete instructor: what to build, where, in which order, how to verify each step, and what never to touch. Read `docs/testing/SESSION-HISTORY-2026-12-06.md` first for the full project briefing — this plan assumes you read it and assumes its rules.
>
> **Critical context that makes this easier than it sounds:** the project has **NOT launched. There are zero real users.** No dual-write safety window, no gradual traffic shifting, no midnight cutovers. You may cut over directly and keep Firestore around only until you prove D1 works, then delete it.
>
> **Owner communication:** English only. He is non-technical. Report after each phase lands, one paragraph, outcome-focused.

---

## 0. Ground Rules (Non-Negotiable)

1. One bounded change per PR. Fresh branch from updated `origin/main` every time. Squash-merge via the auto-merge workflow — **never run a merge command yourself** (the sandbox blocks it; green PRs merge themselves).
2. Local gate before every push: `npx tsc --noEmit` clean → `npm test` (only known failure allowed: `server/processTree.test.ts`, sandbox-only) → `npm run build` → `git diff --check`.
3. CI (`verify` + `E2E browser smoke`) is the truth. Do not push to `main` directly, ever.
4. The current architecture is your friend: **the browser performs zero Firestore I/O** (BFF complete, PRs #926–#935). All database access is behind ONE file — `server/firebaseWorkerAdmin.ts` (the hand-written REST translator; the build aliases `firebaseAdmin → firebaseWorkerAdmin`). You are replacing that file's role. The browser layer changes almost not at all.
5. Do NOT touch the settled contracts (§6 of the handoff): light-mode only, zoom lock, brand orange #FF7000, the receipt design, the money model in handoff §4. The money math (ceil hours/days, 999 cap, grace window, delete-anytime, no refunds) must behave **identically** after migration — there are tests pinning all of it; they are your safety net.
6. Arabic strings in code: real UTF-8 mixed with literal `\u0627…` escapes; tool display cannot be trusted. Patch via python scripts with real Arabic + count asserts (see handoff §7).

---

## 1. Target Architecture (What "Done" Looks Like)

| Concern | Today | After |
|---|---|---|
| Identity | Firebase Auth (browser `signInAnonymously`) + RS256 `verifyIdToken` in Worker + our device-doc/session_index sessions on top | **Worker-issued signed sessions only** (the device-doc + `session_index` model we already have — Firebase was just a token dispenser) |
| Database | Firestore via hand-written REST translator (`server/firebaseWorkerAdmin.ts`) | **Cloudflare D1** (SQLite) via a native binding — the translator is deleted |
| TTL cleanup | expireAt fields + scheduled cron scanning Firestore | Scheduled cron issuing `DELETE … WHERE expire_at < ?` against D1 |
| Secrets | `FIREBASE_SERVICE_ACCOUNT_JSON` (Google service account JSON) + `FIREBASE_PROJECT_ID`/`FIREBASE_DATABASE_ID` vars | None of those. One new secret: `SESSION_TOKEN_SECRET` (HMAC key) |
| Browser deps | `firebase` npm package | Removed |
| Dev deps | `firebase-admin`, `firebase-tools`, `@firebase/rules-unit-testing` | Removed |
| Rules | `firestore.rules` deny-all backstop | Deleted (no browser-reachable DB exists at all) |
| Test DB | `server/workerTestFirestore.ts` (MockFirestore) | A D1 test double backed by in-memory SQLite |

Unchanged: PinRateLimiter Durable Object, all route business logic, the React app (except the auth bootstrap), Cloudflare Pages frontend, CI workflows (mostly).

---

## 2. Phase 1 — Worker-issued Sessions (Firebase Auth removal, "F3")

**Why first:** small, self-contained, zero data migration, removes vendor #1. ~3 PRs.

### PR 1 — session token issuance + verification
- New `server/sessionTokens.ts`: HMAC-SHA256 signed tokens via WebCrypto (`SESSION_TOKEN_SECRET` from env). Payload: `{uid, role, garageId?, deviceId, iat, exp}`. Token format: `base64url(payload).base64url(hmac)`.
- Extend the existing login route (`server/authRoutes` — find the PIN login flow; `server/auth/` currently holds `sessionMarkers.ts`, and the device-doc + `session_index` model already exists): on successful PIN login, mint a session token, store its `sessionId` + expiry in the existing session doc, return it in the response body.
- New Worker middleware (where `verifyIdToken` is called today — start from `server/firebaseWorkerAdmin.ts`'s `verifyIdToken` and trace its callers): verify HMAC + expiry + that the session doc still exists (revocation = delete session doc, same as today).
- Tests: token tamper rejection, expiry rejection, revoked-session rejection, valid-path acceptance.

### PR 2 — browser swap
- Rewrite `src/services/anonymousAuth.ts` and `src/firebase.ts` usage: on app start, the browser calls a new Worker endpoint (or reuses the existing bootstrap) to get a session — anonymous/device sessions mint a token too (role: pending/anon, exactly what the old anonymous user did).
- `src/api/apiClient.ts`: replace the Firebase ID token header with `Authorization: Bearer <sessionToken>` (keep the header name contract the Worker expects — you changed both sides in PR 1, so align them).
- Delete `src/firebase.ts`; remove `firebase` from `package.json` dependencies; delete every `import … from 'firebase/…'` in `src/` (grep: `main.tsx`, `authDiagnosticLogger.ts`, `apiClient.ts`, services — the full list is small).
- Update the test helper `installDefaultWorkerTestSessionHeaders` to mint test session tokens.
- **Verify:** `npx tsc --noEmit`, full suite, build, then check the E2E smoke passes in CI (it exercises login).

### PR 3 — delete the Firebase Auth server remnants
- Delete `verifyIdToken` (RS256/JWK code) from `server/firebaseWorkerAdmin.ts`.
- Delete `server/anonAuthCleanup.ts` + its cron registration (it existed only to delete stale Firebase anonymous users — no Firebase users, no cleanup).
- Remove any `Identity Toolkit` code paths (`deleteUser`, `listUsers`) if no other caller remains (grep first; if a route still uses them, keep until that route is ported in Phase 2 and delete there).

**Phase 1 exit criteria:** zero `firebase/auth` references in the repo, login works in E2E smoke, all money flows green.

---

## 3. Phase 2 — D1 Foundation

### PR 4 — binding + schema + migrations
- **Spike first (before writing PR 4):** do a throwaway verification — `npx wrangler d1 create rq`, apply a draft schema, run one insert + query from a local Worker. If anything here surprises you (limits, tooling, types), STOP and reassess — the rest of this plan assumes D1 behaves as documented. One hour of cheap verification before days of building.
- `wrangler.toml`: add
  ```toml
  [[d1_databases]]
  binding = "DB"
  database_name = "rq"
  database_id = "<create with: npx wrangler d1 create rq, then paste the id>"
  migrations_dir = "server/db/migrations"
  ```
- Create `server/db/migrations/0001_initial.sql` with the schema. Translate the collections 1:1 — **do not redesign the data model; mirror it**, tables keyed by the Firestore doc id (TEXT PRIMARY KEY). Sketch (adjust to the real fields you find in the translator's callers):
  - `garages` (id, name, nameKey, phone, phoneKey, credits REAL, creditRateOverride, prepaidCreditsEnabled, paymentWalletNumber, carsInside, todayCount, isTrial, status, createdByEntityId/Role, createdAt, updatedAt, …)
  - `vehicles` (id, garageId, plateNumber, plateNumberRaw, plateDigits/plateChars as columns for the canonical-plate fallback, type, status, entryTime, enteredByEntityId, enteredByRole, isSubscriber, subscriberId, operationVersion, …)
  - `subscribers` (id, garageId, plateNumberRaw, …)
  - `delegates` (id, phone, name, status, commission fields, …)
  - `credit_requests` (id, delegateId, garageId, amountEgp, status, decidedBy, decidedAt, …)
  - `activity_logs` (id, garageId, actionType, actorUid, actorRole, payload TEXT(JSON), expireAt INTEGER, createdAt) — **index `idx_activity_expire (expireAt)`** and `idx_activity_garage (garageId, createdAt DESC)`
  - `sessions` (id, uid, deviceId, role, garageId?, expiresAt, createdAt) + `session_index` (id, uid, lastSessionId, updatedAt)
  - `system_config` (id PRIMARY KEY = 'global', paymentWalletNumber, creditRate, cacheGeneration, …)
  - `daily_stats` (garageId, day TEXT, entries, exits, revenue REAL, PRIMARY KEY(garageId, day))
  - `idempotency_keys` (key TEXT PRIMARY KEY, scope TEXT, resultPayload TEXT, createdAt) — this replaces the Firestore idempotency probe pattern; the UNIQUE primary key gives you the same insert-conflict rejection for free
  - `pin_rate_limiter` stays in the Durable Object — do NOT move it.
  - Indexes: `garages(nameKey)`, `garages(phoneKey)`, `vehicles(garageId, status)`, `vehicles(plateNumberRaw)`, `subscribers(garageId, plateNumberRaw)`, `credit_requests(delegateId, status)`, `sessions(uid)`.
- Test double: `server/db/testD1.ts` — implement the minimal `D1Database` interface (`prepare().bind().first()/run()/all()`, `batch()`) over `better-sqlite3` (add as devDependency) OR use `@miniflare/d1`. Contract: created fresh per test, migrations applied in the test helper. This is the successor of `server/workerTestFirestore.ts` — study that file's ergonomic first; the ~180 existing route tests must port with minimal churn.
- `env.DB` typing: extend the Worker env type.

### PR 5 — D1 data-access layer
- New `server/db/repos/` — one repo per table (`garages.ts`, `vehicles.ts`, `sessions.ts`, …) exposing typed functions (`getGarage`, `updateGarageCredits`, `insertVehicle`, `queryInsideVehiclesByGarage`, `rangeQueryByNameKey`, …).
- **D1 transaction discipline (critical):** D1 has NO interactive transactions. Every Firestore `runTransaction` block you port must become either (a) `db.batch([...])` for atomic multi-write, or (b) a conditional UPDATE with the check in the WHERE clause (e.g. debit only `WHERE credits >= 1`), or (c) for the check-in/check-out/delete/change-type flows, a single batch containing the read-validated writes plus an idempotency-key insert whose UNIQUE constraint is the concurrency guard. Port the semantics test-by-test: the existing transaction tests are your spec.
- Keep `firebaseWorkerAdmin.ts` fully alive — nothing routes to D1 yet.

**Phase 2 exit criteria:** schema migrated locally (`npx wrangler d1 migrations apply rq --local`), repo layer unit-tested against the test double, production untouched.

---

## 4. Phase 3 — Route-by-Route Port

Port behind an env flag `DATA_BACKEND` (`'firestore' | 'd1'`), default `'firestore'`. Order the ports from least to most money-critical so you build confidence:

1. **PR 6 — read-only admin/delegate/report reads** (admin lists, daily reports, income, delegate dashboard reads). Lowest stakes.
2. **PR 7 — config, sessions, credit requests, subscribers, activity log writes.**
3. **PR 8 — the money core: vehicleRoutes (checkIn, checkOut, delete, changeType), garage credit grants/debits, garage deletion.** Port one route per commit inside this PR; run that route's full test file after each. The parity tests in `server/domain/limits.parity.test.ts` and the route e2e tests in `src/__tests__/cloudflareWorkerVehicleRoutes.test.ts` must pass against D1 — extend the test harness so the same tests run against BOTH backends (parametrize on `DATA_BACKEND`).
- For each route: same request/response contract, same error codes (`INSUFFICIENT_CREDITS`, `VEHICLE_ALREADY_OUTSIDE`, `REFUNDS_NOT_SUPPORTED`, `PRICE_OVERRIDE_INVALID`, …), same audit writes, same idempotency behavior.
- TTL: replace expireAt scan logic with the D1 `expireAt` index delete in the existing scheduled cron.

**Phase 3 exit criteria:** every route test file green under `DATA_BACKEND=d1` (and still green under firestore), `npx tsc --noEmit` clean, full suite green.

---

## 5. Phase 4 — Data Export/Import + Reconciliation (Pre-launch: trivial)

### PR 9 — one-shot migration scripts
- `scripts/export-firestore.ts`: iterate every collection **using the existing translator's** `getAll`/query surface; dump NDJSON to `./migration-dump/` (gitignored).
- `scripts/import-to-d1.ts`: read the dump, insert via the repo layer in batches, preserving ids, timestamps (as INTEGER epoch ms), and the PIN hashes **byte-for-byte** (the pinCrypto salt is unchanged — existing PINs must keep working; never rehash).
- `scripts/reconcile.ts`: compare per-collection counts, `SUM(credits)` per garage, `carsInside` per garage vs inside-vehicle counts, idempotency-key counts. Output a table; exit non-zero on any mismatch.
- Run: export → import → reconcile (all locally against the remote D1 + production Firestore; pre-launch so no traffic concerns).
- **Do not delete anything from Firestore yet.**

---

## 6. Phase 5 — Cutover + Deletion

### PR 10 — flip
- `wrangler.toml` / deploy vars: `DATA_BACKEND = 'd1'`. Deploy. Run the Production Gate smoke against production. Manually exercise in the live app (the owner can test): check-in, checkout, delete, change-type, price override, PIN login, admin lists, credit grant, wall behavior.
- Rollback = set `DATA_BACKEND` back to `'firestore'` and redeploy (there is also `worker-rollback.yml`). Firestore is still intact and was never written after the Phase 4 dump — decide with the owner whether a re-dump + re-import is acceptable for anything written between dump and rollback (pre-launch: it will be nothing or trivial).

### PR 11 — delete Firebase
After **at least 3 days** of green production on D1 (owner confirms):
- Delete: `server/firebaseWorkerAdmin.ts`, `server/firebaseAdmin.ts`, `firestore.rules`, `server/workerTestFirestore.ts`, the `DATA_BACKEND` flag + the firestore code paths in routes, `@firebase/rules-unit-testing`, `firebase-admin`, `firebase-tools` devDeps, `FIREBASE_*` vars from `wrangler.toml`, and the `FIREBASE_SERVICE_ACCOUNT_JSON` secret (owner removes it in the Cloudflare dashboard; tell him explicitly).
- Replace the dual-backend test parametrization with D1-only.
- Update docs: `docs/PROJECT.md` (architecture section), `docs/OPERATIONS.md` (TTL commands become `wrangler d1 execute "DELETE FROM activity_logs WHERE expire_at < …"; add a D1 backup line: Time Travel covers 30-day point-in-time restore), `README.md` (stack line), `AGENTS.md` (rules that mention Firestore/browser-I-O — keep the "browser does zero DB I/O" rule, reworded to D1).
- Final: full gate + E2E in CI, then tell the owner to open the Firebase console and **delete the Firebase project entirely** (kills the last bill line item).

---

## 7. Risks & Traps (Learned the Hard Way Here)

1. **D1 has no interactive transactions.** Do not port a Firestore transaction as "read, then write, then write" — that's a race. Use `batch()` + unique-constraint idempotency + conditional WHERE updates. This is the single most dangerous part of the port; the money tests exist to catch it.
2. **Number types:** Firestore stores numbers; SQLite INTEGER vs REAL — store money as REAL only where it's already fractional (EGP amounts), integers for credits/counts. Never let `999` become `999.0000001` in a display path; format at the edge as today.
3. **Timestamps:** keep epoch-ms INTEGER everywhere; port the exact same clock semantics (`useServerTimeNow`, server-recorded `entryTime` — the type-change feature depends on entryTime being preserved byte-exact through migration).
4. **Booleans:** SQLite has no true booleans (0/1). Centralize conversion in the repos, never in route code.
5. **The `reconcile` step is not optional.** Money invariants first, counts second.
6. **Do not "improve" the schema** beyond indexes. Mirroring keeps the port mechanical and reviewable. Optimize after cutover, in separate PRs, if ever.
7. **Keep every existing test passing** — they encode the owner's business rules. If a test contradicts the D1 port, the port is wrong.
8. If CI's E2E smoke breaks on auth after PR 2, check `installDefaultWorkerTestSessionHeaders` first — it's the test-side session oracle.

## 8. Effort & Order Summary

| Phase | PRs | Effort | Risk |
|---|---|---|---|
| 1. Worker sessions | 3 | ~1 day | Low (no data) |
| 2. D1 foundation | 2 | ~1–2 days | Low (nothing routes to it) |
| 3. Route ports | 3 | ~2–3 days | Medium (money core) |
| 4. Export/import | 1 | ~0.5 day | Low (reconcile guards it) |
| 5. Cutover + delete | 2 | ~1 day | Low post-burn-in |
| **Total** | **11** | **~5–7 focused days** | |

Report to the owner after each phase: what landed, what you verified, what's next. After PR 11, write the closing report and update the handoff file (`docs/testing/SESSION-HISTORY-2026-12-06.md` §3 architecture table + §8 parked items — F3 and the translator are then done).
