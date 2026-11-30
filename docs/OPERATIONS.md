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
