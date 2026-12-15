# RQ security rules

Every private collection and API route requires authentication. Every garage-scoped operation derives scope from the server-owned session and rejects cross-garage identifiers. Role fields and garage IDs supplied in request bodies are never authority.

The Worker verifies session tokens (HMAC-signed by the Worker's own secret, with 24-hour idle expiry), validates the active role session against D1, applies role permissions, validates input, and performs sensitive writes through D1 write doors (guarded sequential statements with INSERT-ON-CONFLICT idempotency). The browser has zero direct database access — all reads and writes go through authenticated, role-scoped Worker routes.

Credit balances, ledger entries, subscriber renewals, vehicle billing, commissions, settlements, events, and projections are not client-authoritative. Financial requests require idempotency and request-fingerprint protection.

Subscription-package state (expiry, sales rows, delegate commission) is server-owned and written only through the package write doors. `activatePackageDoor` extends `garages.packageEndsAt` under an optimistic compare-and-set retry (concurrent activations stack days rather than overwriting), resolves the delegate before paying commission (a non-existent delegate id yields zero commission, not a phantom sale), and guards its idempotency claim with `deleteStaleIdempotencyClaim` on failure so a retry with the same key re-claims cleanly. `approvePackageRequestDoor` and `rejectPackageRequestDoor` finalize the request with an atomic conditional `UPDATE ... WHERE status = 'pending'`, so concurrent reviewers cannot both move money; the approve route additionally requires an idempotency key (it is a money path). `createPackageRequestDoor` collapses its duplicate-pending check and insert into one `INSERT ... SELECT ... WHERE NOT EXISTS`, eliminating the TOCTOU race that let two identical requests through.

Subscriber lookup and management must not expose owner names, phone numbers, notes, or dates outside authorized garage scope. Public endpoints must return minimum necessary data and have abuse controls.

## Required abuse tests

Test anonymous access, invalid/expired sessions, cross-garage reads and writes, role spoofing, body garage spoofing, duplicate/replayed requests, reused idempotency keys with changed payloads, malformed money/date/type/ID values, direct database access attempts, oversized payloads, and rate limits.

## Data safety

Use synthetic emulator fixtures locally. Never commit secrets or real customer data. Destructive production data work requires exact collection and predicate scope, a backup/export, resumable bounded execution, authorization, and post-operation verification.

A release is not security-complete because the test suite passes. Worker route authentication, scope, validation, response minimization, rate limiting, idempotency, and production configuration must also be tested. Rate limiters: PIN login 5/min/IP (DO-backed), financial routes 30/min/actor (D1-backed), garage deletion 3/min/actor (D1-backed).
