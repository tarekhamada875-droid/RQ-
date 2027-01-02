# RQ operations

## Request evidence

Frontend operations may send operation and correlation identifiers. The Worker operation trace records endpoint, authenticated role, garage scope, result, duration, and timestamps without storing passwords, tokens, PINs, request bodies, full plate data, payment details, or IP addresses.

The trace is diagnostic evidence, not the business authority. The authoritative effect is represented by the transaction, package records, ledger, domain event, and activity record. Monthly subscriber records are phone-local and are not part of the server trace.

## The load model (package + offline-notebook model, 2026-12-19)

Vehicle visits never reach the server — they live in the garage phone's notebook. The server's traffic is therefore:

- **Online moments** (garage dashboard mount / reconnect / foreground): one `GET /api/garages/:id` for flags+expiry. Subscriber records are not synchronized.
- **Session writes** for those moments (device session docs + `session_index`).
- **Money ops** (package activations, requests, settlements) — the only idempotency-record writers.
- **Admin + delegate panel usage** (lists, income pages, pending queues) — on demand only, no always-on listeners.

Example at 100 garages × 100 cars/day: the 250,000 monthly visits cost the server **zero writes**. Even a heavy sync pattern (every garage opening the app ~20×/day online) lands around ~300K D1 rows read/day against the 5M/day free quota, and a few thousand writes/day against 100K/day. The free tier serves this plan with roughly 90%+ headroom; reads become the first binding constraint only around several thousand garages.

Monitor: route latency, D1 reads/writes, transaction retries, authentication and authorization failures, rate limits, and missing operation traces. Set Cloudflare request limits and D1 usage alerts before public launch.

## Renewal request storage (2027-01)

Garage renewal requests live in `garage_package_requests` (migration 0016): id, garage, package, price, sender phone, status, and review fields. The legacy delegate `package_requests` table and its historical rows are intentionally left in place — nothing reads or writes them anymore, and no destructive migration has been approved. `package_sales` remains the source for garage history and admin income; new sale rows carry no delegate attribution.

## Backup and recovery

Before destructive data work, export the exact affected collections and verify that the export is readable. Destructive operations must be bounded, resumable, authorized, and followed by a count/residue check. Test restoration before treating backups as production-ready.

The notebook is **device-local by design**: a wiped or lost phone loses that garage's visit history and monthly subscribers unless the offline backup is restored (accepted owner decision; the app warns on persistence refusal and detected wipes). Server-side data (garages, packages, sales, events, sessions, and retained legacy rows) follows the D1 backup procedures above.

## Production checks

Verify Worker health/version (`/api/health`, `/api/version`), Pages deployment, D1 schema/migrations status, and the latest Production Gate. A successful UI response alone does not prove the backend transaction or financial records are correct.

## Trace retention

Operation traces should have a bounded retention policy. The nightly D1 cleanup sweep handles `activity_logs` (30-day `expireAt`) and `idempotency_records` (24h expiry) automatically; monitor D1 storage growth in the Cloudflare dashboard.

## Nightly cleanup capacity

The Worker uses the existing four UTC cron ticks plus the Cairo gate in `server/growthCleanup.ts`; the gate currently admits one effective run per day at Cairo 04:00 in the pinned winter/summer schedules.

Each run has ONE shared hard-delete budget, default 1,200 and configurable with `CLEANUP_DELETE_BUDGET_PER_RUN`. The scheduled handler runs session cleanup and TTL cleanup sequentially. The budget is shared by:

- `session_index`: deactivated rows past the 24-hour retention window;
- `idempotency_records`: rows past `expiresAt`;
- `activity_logs`: rows past `expireAt` (the 30-day rolling window);
- `rate_limits`: rows past `expiresAt`.

Each delete is limited in SQL. If the budget is exhausted, remaining expired rows are not hard-deleted until later runs, and `[Worker Cleanup] CAP REACHED` is logged. Session deactivation and session lifetime rules are unchanged. Cleanup never deletes phone-local visits, garages, subscribers, packages, sales, events, or delegate earnings.

The default is a safety setting, not a product rule. Raise `CLEANUP_DELETE_BUDGET_PER_RUN` only after monitoring D1 usage and the cleanup backlog.

## D1 scale-up checklist (H2, 2026-12-11)

Run this the day the D1 free plan starts pinching. Nothing else in the app needs to change.

1. **Monitor D1 usage** in the Cloudflare dashboard (Workers & Pages → D1 → rq database → Metrics). Watch reads/day and writes/day against the free quotas (5M reads, 100K writes).
2. **Raise the cleanup budget** in `wrangler.deploy.toml` env (`CLEANUP_DELETE_BUDGET_PER_RUN`, e.g. `1200` → `12000`) and redeploy the Worker so a backlog drains faster.
3. **Verify within a day**: the `[Worker Cleanup]` log line shows no `CAP REACHED`; D1 metrics show the nightly sweep deletions — none of this changes what phones download.
4. **Do not reintroduce subscriber delta sync or read replication for it.** Subscriber records are phone-local; no server subscriber synchronization route exists.

## Historical measurements

The load measurements taken under the retired online-visit model (per-visit D1 read/write counts, check-in `Server-Timing` latency, free-tier saturation at ~1,428 visits/day) described architecture that no longer exists — visits are notebook-local. They remain available in git history for evidence. Current load is the online-moment model at the top of this document.
