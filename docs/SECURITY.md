# RQ security rules

Every private collection and API route requires authentication. Every garage-scoped operation derives scope from the server-owned session and rejects cross-garage identifiers. Role fields and garage IDs supplied in request bodies are never authority.

The Worker verifies session tokens (HMAC-signed by the Worker's own secret), validates the active role session against D1, including garage authentication eligibility (pending, rejected, locked, suspended, and deletion-in-progress garages are rejected), applies role permissions, validates input, and performs sensitive writes through D1 write doors (guarded statements committed in atomic batches with INSERT-ON-CONFLICT idempotency). Self-release is limited to the authenticated UID; cross-UID release requires the authenticated principal itself to have the admin role, not merely another active admin session for that UID. Admin and delegate sessions retain the 24-hour idle expiry and 30-day token backstop. Garage sessions are exempt from inactivity expiry and token-age logout: they remain valid through long offline periods while their active, eligible D1 device session remains valid. The garage phone also keeps that credential usable after its stored numeric expiry; explicit logout, admin revocation, and account status changes still apply. The existing five-minute per-isolate session cache remains the propagation window for revocation and status changes. The browser has zero direct database access — all reads and writes go through authenticated, role-scoped Worker routes.

Package state (catalog, `garages.packageEndsAt`, sales rows, delegate commission) is **server-owned** and written only through the package write doors. The garage phone learns exactly one money fact — the immutable expiry date — so client-side money manipulation is structurally impossible. Money requests require idempotency and request-fingerprint protection; package activation commits its claim/result and related writes in one atomic D1 batch so a failed write cannot leave a partial sale or retry result. The garage payment-request door (`POST /api/garages/package-requests`, owner decision 2027-01) derives the garage from the session, validates the sender phone server-side, prevents duplicate pending requests atomically, and stores the request without any delegate identity. The approve door claims `pending → approved` atomically so concurrent reviewers cannot both move money, and reverts the claim if activation fails. Delegate commission is calculated separately by `rewardWrites.ts` using `garages.createdByDelegateId`; no route trusts a browser-supplied delegate id — new sale rows are written with delegateId NULL.

Garage create and rate-update routes validate nonnegative rates and require at least one paid rate, using the same `shared/domain/garageRates.ts` rule as the UI. The Worker remains authoritative; browser-supplied rates cannot bypass creation or update validation, and offline sync cannot turn an explicit zero into a stale nonzero price.

`POST /api/activity-logs/add` is a deliberate tarpit: it answers 403 `SERVER_GENERATED_ONLY` to any client attempting to write logs (pinned by `src/__tests__/workerParityRoutes.test.ts`). Activity logs are server-generated only.

## The offline notebook

The notebook (`src/offline/`) is **device-local and garage-private**: visit history, today's counts, revenue, and monthly subscriber records never leave the phone. The server stores no visit or subscriber-management data, so there is nothing to leak from those paths. The notebook enforces the subscription expiry itself from the immutable `packageEndsAt` seeded at bootstrap. It also copies the Worker’s `isDeleting` flag during bootstrap and every flags sync rather than forcing it off, so the shared offline check-in/check-out rules enforce an active garage deletion. A storage wipe is detected locally (localStorage `rq_notebook_ever_bootstrapped` flag vs. the IndexedDB profile) and surfaced to the owner; the server is not involved.

Subscriber records and PII stay in the notebook, isolated by garage ID and protected by the existing offline backup/restore validation. No subscriber delta route, lookup endpoint, or server synchronization path is registered; do not reintroduce one.

Backup restore validates metadata and records before replacing phone data. Car keys are canonicalized from `plateNumberRaw` in both storage implementations, and backups with mismatched or malformed records are rejected rather than risking unreadable or stale visits.

## Rate limiters

PIN login 5/min/IP (Durable-Object-backed), financial and package mutation routes 30/min/actor (D1-backed), including catalog saves, package requests, activation, approval/rejection, delegate settlement, and garage creation (which shares the financial limiter — there is no separate per-creation limit).

## Required abuse tests

Test anonymous access, invalid/expired sessions, cross-garage reads and writes, role spoofing, body garage spoofing, duplicate/replayed requests, reused idempotency keys with changed payloads, malformed money/date/type/ID values, direct database access attempts, oversized payloads, and rate limits. Local subscriber isolation and expiry-independent management are covered by `src/offline/subscriberService.test.ts` and `src/offline/engine.test.ts`.

## Data safety

Use synthetic fixtures locally. Never commit secrets or real customer data. Destructive production data work requires exact collection and predicate scope, a backup/export, resumable bounded execution, authorization, and post-operation verification.

A release is not security-complete because the test suite passes. Worker route authentication, scope, validation, response minimization, rate limiting, idempotency, and production configuration must also be tested.
