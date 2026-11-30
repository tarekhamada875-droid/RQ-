# RQ operations

## Request evidence

Frontend operations may send operation and correlation identifiers. The Worker operation trace records endpoint, authenticated role, garage scope, result, duration, and timestamps without storing passwords, tokens, PINs, request bodies, full plate data, payment details, or IP addresses.

The trace is diagnostic evidence, not the business authority. The authoritative effect is represented by the transaction, vehicle/subscriber record, ledger, domain event, activity record, and projection.

## Monitoring

Monitor route latency, Firestore reads/writes, transaction retries, authentication and authorization failures, rate limits, listener counts, summary fallback frequency, report page counts, stale summaries, and missing operation traces. Set Firebase budget alerts and Cloudflare request limits before public launch.

## Backup and recovery

Before destructive data work, export the exact affected collections and verify that the export is readable. Destructive operations must be bounded, resumable, authorized, and followed by a count/residue check. Test restoration before treating backups as production-ready.

## Production checks

Verify Worker health/version, Pages deployment, Firestore ruleset identity, required indexes, and the latest Production Gate. A successful UI response alone does not prove the backend transaction or financial records are correct.

## Trace retention

Operation traces should have a bounded retention policy such as Firestore TTL on `expiresAt`. Confirm the policy in the target Firebase project and monitor storage growth.

## Nightly cleanup capacity (D4, 2026-11-30)

Every record family has a lifecycle. The Worker's growth cleanup runs once a day (Cairo 04:00–04:04, ≈5 cron invocations), deletes at most 12 pages × 450 docs per family per invocation, and shares ONE per-run delete budget (default 1,200 deletes → ≈6,000/day) so a backlog can never eat the production write quota. Families drain in priority order (recurring growth first, one-time legacy stock last). When a family cannot finish, the run logs a `[Worker Cleanup] CAP REACHED` warning naming it — investigate, do not ignore.

| Family | Written today | Growth at ~1,500 visits/day | Worker capacity/day | Long-term deleter |
|---|---|---|---|---|
| `idempotency_records` | 2 per visit (check-in + check-out) | ~3,000/day | ≤6,000/day | TTL policy on `expiresAt` (recommended — deletes become quota-free) |
| `activity_logs` | money ops only (commissions, credit ops, deletes) | ~50/day | ≤6,000/day | TTL policy on `expireAt` (primary mechanism; enable once) |
| `session_index` | one doc per device + PIN pair | ~100–500/day | ≤6,000/day | worker 90-day sweep (a TTL policy needs an `expiresAt` field on session docs first) |
| `garages/{id}/vehicles` legacy `status:'outside'` shells | none since 2026-11-30 (check-out deletes the visit doc) | 0 — one-time legacy stock | ≤6,000/day | drains, then idles |
| `garages/{id}/events` retired diary types | none since 2026-11-30 | 0 — one-time legacy stock | ≤2,400/day | drains, then idles; money event types are never swept |

Write math per visit: 12 writes (check-in 6 + check-out 6, the visit doc itself is a delete at check-out) plus ~2 cleanup deletes the next day ≈ 14 quota ops/visit.

- Free plan (20,000 writes/day) saturates at ≈1,400 visits/day including cleanup deletes (≈1,650 once the TTL policies above are enabled, since policy deletes are quota-free). Past that, flip the Firebase project to Blaze and raise `CLEANUP_DELETE_BUDGET_PER_RUN` (e.g. `12000` → 60,000 deletes/day).
- Enable the TTL policies once (idempotency `expiresAt` is written 24 h ahead; activity `expireAt` 30 days ahead):
  `gcloud firestore fields ttls update expiresAt --collection-group=idempotency_records --enable-ttl`
  `gcloud firestore fields ttls update expireAt --collection-group=activity_logs --enable-ttl`
- At the audit ceiling (hundreds of garages × 1,000 cars/day) worker-side cleanup cannot keep up by design: TTL policies are mandatory there and the sweep stays as the backstop. Steady state with TTLs enabled: idempotency ≈ 2 docs × 1 day × daily visits; activity_logs ≈ 30 days of money ops — both bounded forever.

### The 5-minute "flip Firebase to paid" checklist (H2, 2026-11-30)

Run this the day the free plan starts pinching — the capacity math above says that is ≈1,400 visits/day. Nothing else in the app needs to change.

1. **Upgrade the project to Blaze** (Firebase console → Usage and billing → Upgrade). Reads/writes keep working; you start paying per operation beyond the free quota. Set a budget alert first (Monitoring → Budget alerts) so a runaway loop emails you instead of a card.
2. **Enable the two TTL policies** (deletes become quota-free and the nightly sweep becomes a backstop):
   `gcloud firestore fields ttls update expiresAt --collection-group=idempotency_records --enable-ttl`
   `gcloud firestore fields ttls update expireAt --collection-group=activity_logs --enable-ttl`
3. **Raise the cleanup budget** in `wrangler.deploy.toml` env (`CLEANUP_DELETE_BUDGET_PER_RUN`, e.g. `1200` → `12000` → 60,000 deletes/day) and redeploy the Worker so a backlog drains faster.
4. **Verify within a day**: the `[Worker Cleanup]` log line shows no `CAP REACHED`; Firestore usage graphs show the TTL deletions; the bundle guard (`tools/bundle-baseline.json`) is untouched — none of this changes what phones download.

## Index audit (E1, 2026-11-30)

Every production query mapped to the index that serves it. Scope: `server/` — the client never
talks to Firestore directly (all reads/writes go through the Worker REST translator, enforced by
`firestore.rules`), so the server is the complete production query surface. Automatic
single-field indexes cover: single-field equality / range / orderBy, equality-only pairs
(zigzag merge join), and equality + `__name__` ordering (every index entry carries the doc
name as trailing key; explicit `__name__` orderBy is servable when its direction matches the
last index field's direction).

Result: 14 declared composites → 13 kept (every one has a verified live query), **1 orphan
removed**, 0 missing composites — removal-only change, no deploy-order hazard.

Composite-required query sites (query → serving index from `firestore.indexes.json`):

| Query site | Shape | Serving index |
|---|---|---|
| `server/vehicleRoutes/reads.ts:31` | `garages/{id}/vehicles` where `status=='inside'` orderBy `entryTime desc` | `vehicles(status, entryTime DESC)` |
| `server/vehicleRoutes/reads.ts:78` | `activity_logs` where `garageId==` + `timestamp` range, orderBy `timestamp desc` | `activity_logs(garageId, timestamp DESC)` |
| `server/garageRoutes/create.ts:128,:261` | `garages` where `createdByDelegateId==` + `createdAt` day range | `garages(createdByDelegateId, createdAt ASC)` |
| `server/financialRoutes.ts:40` via `readWorkerFirestorePage` | `garages` where `createdByDelegateId==` orderBy `createdAt desc, __name__ desc` | `garages(createdByDelegateId, createdAt DESC)` |
| `server/financialRoutes.ts:41` via same helper | `garages` where `referrerId==` orderBy `createdAt desc, __name__ desc` | `garages(referrerId, createdAt DESC)` |
| `server/creditGrantRoutes.ts:457-459` (no `kind`) | `credit_ledger` where `garageId==` orderBy `occurredAt desc, __name__ desc` | `credit_ledger(garageId, occurredAt DESC)` |
| `server/creditGrantRoutes.ts:457-459` (with `kind`) | `credit_ledger` where `garageId==` + `kind==` orderBy `occurredAt desc, __name__ desc` | `credit_ledger(garageId, kind, occurredAt DESC)` — with a graceful FAILED_PRECONDITION fallback to the unfiltered page |
| `server/incomeRoutes.ts:85-87` | `credit_ledger` where `kind=='paid_grant'` orderBy `occurredAt desc, __name__ desc` | `credit_ledger(kind, occurredAt DESC)` |
| `server/creditRequestRoutes.ts:120` | `credit_requests` where `delegateId==` orderBy `createdAt desc` | `credit_requests(delegateId, createdAt DESC)` |
| `server/creditRequestRoutes.ts:158` | `credit_requests` where `status==` orderBy `createdAt desc` | `credit_requests(status, createdAt DESC)` |

Declared composites whose matching query is equality-only (kept; zigzag merge join could also
serve them): `credit_requests(garageId, status)` ← `creditRequestRoutes.ts:67-68`;
`private_pins(entityId, entityType)` and `pin_reservations(entityId, entityType)` ←
`garageDeletionCleanupAdapter.ts:33-34`.

Removed orphan: `activity_logs(garageId ASC, actionType ASC, timestamp DESC)` — `actionType`
is a **write-only** field since #885 (activity logs carry money ops only); every hit for it in
`server/` is a writer (`buildActivityLogEntry`) or a test asserting writes. The complete set of
read shapes on `activity_logs` is: `garageId==` (auto), `garageId==`+timestamp range (table
above), `expireAt<` D4 sweep (auto) — no query can ever use the 3-field index. Removed from
`firestore.indexes.json` in the E1 PR; the next `firebase deploy --only firestore:indexes`
retires the deployed copy (CLI prompts / requires `--force` for deletions). Every
`activity_logs` write drops two composite index entries of overhead. A negative guard in
`tools/firestore-rules-security.test.mjs` keeps the orphan from silently returning.

Everything else on the server query surface is auto-indexed (single-field equality/range/orderBy,
`__name__` pagination, the D4 collection-group sweeps) — inventory re-verified 2026-11-30.
