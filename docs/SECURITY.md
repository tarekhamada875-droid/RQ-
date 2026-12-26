# RQ security rules

Every private collection and API route requires authentication. Every garage-scoped operation derives scope from the server-owned session and rejects cross-garage identifiers. Role fields and garage IDs supplied in request bodies are never authority.

The Worker verifies session tokens (HMAC-signed by the Worker's own secret, with 24-hour idle expiry), validates the active role session against D1, including garage authentication eligibility (pending, rejected, locked, suspended, and deletion-in-progress garages are rejected), applies role permissions, validates input, and performs sensitive writes through D1 write doors (guarded statements committed in atomic batches with INSERT-ON-CONFLICT idempotency). Self-release is limited to the authenticated UID; cross-UID release requires the authenticated principal itself to have the admin role, not merely another active admin session for that UID. The existing five-minute per-isolate session cache remains the propagation window for revocation and status changes. The browser has zero direct database access — all reads and writes go through authenticated, role-scoped Worker routes.

Package state (catalog, `garages.packageEndsAt`, sales rows, delegate commission) is **server-owned** and written only through the package write doors. The garage phone learns exactly one money fact — the immutable expiry date — so client-side money manipulation is structurally impossible. Money requests require idempotency and request-fingerprint protection; package activation commits its claim/result and related writes in one atomic D1 batch so a failed write cannot leave a partial sale or retry result. The package-request approve door claims `pending → approved` atomically so concurrent reviewers cannot both move money, and reverts the claim if activation fails.

Garage create and rate-update routes validate nonnegative rates and require at least one paid rate, using the same `shared/domain/garageRates.ts` rule as the UI. The Worker remains authoritative; browser-supplied rates cannot bypass creation or update validation, and offline sync cannot turn an explicit zero into a stale nonzero price.

`POST /api/activity-logs/add` is a deliberate tarpit: it answers 403 `SERVER_GENERATED_ONLY` to any client attempting to write logs (pinned by `src/__tests__/workerParityRoutes.test.ts`). Activity logs are server-generated only.

## The offline notebook

The notebook (`src/offline/`) is **device-local and garage-private**: visit history, today's counts, and revenue never leave the phone. The server stores no visit data, so there is nothing to leak from it. The notebook enforces the subscription expiry itself from the immutable `packageEndsAt` seeded at bootstrap. It also copies the Worker’s `isDeleting` flag during bootstrap and every flags sync rather than forcing it off, so the shared offline check-in/check-out rules enforce an active garage deletion. A storage wipe is detected locally (localStorage `rq_notebook_ever_bootstrapped` flag vs. the IndexedDB profile) and surfaced to the owner; the server is not involved.

The subscriber delta route (`GET /api/garages/:id/subscribers/delta`) is garage-scoped like every subscriber read: a garage principal can only read its own subscribers, delegates/admins only within their authorization, and deleted ids come exclusively from that garage's own event ledger. New clients persist the optional `subscribersSyncCursor` event-row cursor; legacy numeric-only clients receive a full-resync signal instead of a lossy timestamp delta. Cursor and page inputs are validated, and every read remains restricted to the authenticated garage scope.

Backup restore validates metadata and records before replacing phone data. Car keys are canonicalized from `plateNumberRaw` in both storage implementations, and backups with mismatched or malformed records are rejected rather than risking unreadable or stale visits.

## Rate limiters

PIN login 5/min/IP (Durable-Object-backed), financial and package mutation routes 30/min/actor (D1-backed), including catalog saves, package requests, activation, approval/rejection, delegate settlement, and garage creation (which shares the financial limiter — there is no separate per-creation limit).

## Required abuse tests

Test anonymous access, invalid/expired sessions, cross-garage reads and writes, role spoofing, body garage spoofing, duplicate/replayed requests, reused idempotency keys with changed payloads, malformed money/date/type/ID values, direct database access attempts, oversized payloads, and rate limits. The delta route's own matrix: cross-garage 403, malformed/`negative` since 400, cursor paging, and single-garage isolation (`server/__tests__/subscriberDeltaRoute.test.ts`).

## Data safety

Use synthetic fixtures locally. Never commit secrets or real customer data. Destructive production data work requires exact collection and predicate scope, a backup/export, resumable bounded execution, authorization, and post-operation verification.

A release is not security-complete because the test suite passes. Worker route authentication, scope, validation, response minimization, rate limiting, idempotency, and production configuration must also be tested.
