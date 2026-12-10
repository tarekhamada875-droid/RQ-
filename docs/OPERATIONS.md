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
| root session docs (`admin_sessions/{uid}`, `delegate_sessions/{uid}`, `garage_sessions/{uid}`) | none since #937 (retired — the device doc + `session_index` are the only session records) | 0 — one-time legacy stock | ≤6,000/day | drains via the worker 90-day `lastActive` sweep, then idles |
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
4. **Verify within a day**: the `[Worker Cleanup]` log line shows no `CAP REACHED`; Firestore usage graphs show the TTL deletions — none of this changes what phones download.

## Measured numbers (H1, 2026-11-30)

The plan's own tools, run at main `a927939`. "Measured" = real output from a committed tool run
today; "counted" = read/written docs counted line-by-line from the code at this commit; nothing
below is estimated unless labeled.

**Per-visit cost (the money-path unit).** Reads: the MP-1 read-ledger harness
(`npx vitest run src/__tests__/mp1-read-ledger.test.ts`) measured a full check-in → check-out
cycle at **10 Firestore reads** (0% divergence from its pinned model; all six flows — session
open 8, dashboard open 22, delegate poll 6–7, admin view 42 — matched exactly). Writes: counted
from the code — check-in 6 writes, check-out 5 writes + 1 delete = **12 quota ops per visit**,
vs **15 writes/visit** before the D-phase decisions (#885/#893/#895, verified from the pre-#885
code): **−20%**, and the visit doc + both diary/log copies stop existing entirely. Session reads
are 0 per request on a warm auth cache (5-min window) and 8 cold.

**Latency.** The only honest p95 check-in number comes from real traffic: every check-in response
carries `Server-Timing: check-in;dur=…` — read it off any production request. (The synthetic staging load-test tooling was removed on 2026-12-02; production `Server-Timing` is the authoritative latency source.) What IS measured locally: the B-phase parallelization cut the
check-in critical path from 3 serial round trips to 1 (ledger estimate ~5–15 ms/op intra-region).

**Free-tier headroom (write math).** Writes: free 20,000/day saturates at ≈1,428
visits/day fleet-wide (14 ops/visit incl. cleanup deletes), ≈1,666 once the two TTL policies are
enabled. At the two planning scenarios — 10 garages × 150 visits/day = 1,500 visits/day — today's
code lands at 105% of the free write budget (90% with TTLs enabled: flip or upgrade, this is the
H2 checklist's exact trigger point). At 50 garages × 150 visits/day the free plan is 5.25×
over on writes: Blaze is mandatory at that scale, no code change avoids it.

**Storage projection per collection (steady-state doc counts).** Scenario units: S10 = 10
garages × 150 visits/day; S50 = 50 × 150. The lifecycle decisions are what keeps this table
bounded — before them, `vehicles` accumulated every visit forever (547K docs/year at S10,
2.7M/year at S50) and `events` grew 2 docs/visit on top (1.1M–5.5M/year).

| Collection | S10 steady | S50 steady | Mechanism |
|---|---|---|---|
| `garages/{id}/vehicles` | ≈150 (peak inside) | ≈750 | deleted at check-out (D5) — was +547K/2.7M docs per year |
| `garages/{id}/events` | 0 new | 0 new | diary retired; legacy stock drains via D4 sweep |
| `activity_logs` | ≈1,500 | ≈7,500 | money ops ≈50/250 per day × 30-day TTL |
| `idempotency_records` | 3,000–6,000 | 15,000–30,000 | 2/visit, lives 1–2 days (TTL at +24 h; sweep margin +24 h) |
| `daily_stats` | +3,650/year | +18,250/year | 1/garage/day, permanent **by design** — this is the visit history since D5 |
| `maintained_summary/daily_*` | +3,650/year | +18,250/year | 1/garage/day — **no deleter exists**; only today's doc is ever read. The last unbounded daily collection: give it a TTL field or a D4 family (owner decision, cheap) |
| `session_index` | 9,000–45,000 | same | device/PIN pairs, 90-day sweep |
| `credit_ledger` | +18,250/year | +91,250/year | money records, keep forever by design |

Total steady-state after one year ≈ 59K docs at S10, ≈186K docs at S50 — at a labeled
0.5–1 KiB/doc assumption that is ≈30–60 MB and ≈95–190 MB, far inside the 1 GiB free storage
allowance. Storage is not the constraint at any scale; the write quota is.

**Tool inventory for reruns**: `npx vitest run src/__tests__/mp1-read-ledger.test.ts` (per-flow Worker-side read counts, divergence-warns at 20%). The ten-garage readiness/load-test and pagination-benchmark tools were removed on 2026-12-02; production `Server-Timing` covers latency checks.

## Rendering performance plan (owner plan, 2026-12-01)

Owner-directed 60fps upgrade for 2017–2020 Android (2–3GB RAM) with zero color/layout/theme
changes. Three PRs, all guarded by contract tests:

- **Instant checkout lookup (#903).** The red "إصدار فاتورة خروج" button now appears on the
  keystroke itself for any plate this device has a Worker-confirmed check-in for — an in-memory
  echo (`useKnownInsideVehicles`) fed by the check-in response payload and cleared by confirmed
  check-outs/inside deletes. **Cost: zero extra Firestore reads.** The retired always-on
  vehicles stream (PR2, 2026-11-23) is NOT re-added; the debounced server verification still
  runs for every valid typed plate (same 1 read), so a stale echo is self-correcting and the
  Worker's ALREADY_INSIDE/ALREADY_OUTSIDE guards remain the backstop. Plates checked in on other
  devices fall back to the existing 250ms lookup path.
- **409-learn (owner DevTools find, 2026-12-01).** The owner's DevTools session showed the
  dead-end: a re-check-in of an inside car returns the "هذه السيارة موجودة بالفعل بالداخل"
  toast, clears the keyboard, and the attendant tries again (two 409s in one session). The
  check-in 409 body now carries the existing vehicle (already read for the duplicate decision —
  zero extra reads, no actor-identity fields); the client echo learns it and the typed plate is
  KEPT, so the action area flips to the red checkout button (instant on the next keystroke,
  ~250ms via the existing verification otherwise) instead of dead-ending. Mirror fix: a checkout
  rejected with ALREADY_OUTSIDE (car left on another device) now drops the stale echo entry and
  closes the modal. Deploy-skew safe: a 409 without a payload keeps the old clear-the-plate
  behavior.
- **GPU-only rendering (#904).** Transform-only tactile press (110ms, scale3d) on rate cards /
  checkout button / keyboard keys; all `transition-all`/`transition-colors` utilities removed
  (color changes are instant); `tabular-nums` on live numbers; `contain: layout style` on dense
  cards; backdrop blur eliminated. Shadow/hover/theme-transition removals from earlier owner
  decisions were verified, not re-implemented. Guard: `src/__tests__/gpuRenderingContract.test.ts`.
- **Offline visual guide (#905).** The offline screen is a zero-dependency inline-SVG + CSS
  loop teaching the pull-shade → tap-mobile-data gesture (tile flips to #22c55e with ✓, 4G ✕→✓,
  held green 1.8s). Always-light mode, fixed-size `contain: strict` phone stage,
  `will-change` limited to the 4 active guide elements. The pre-React splash in `index.html`
  mirrors the component; Guard: `src/__tests__/offlineGuideContract.test.ts` (enforces the
  class-inventory sync between component and splash).
- **Physics feel pass (#908, owner request "Mistral-grade physics on the same low-end
  Android").** Content ARRIVES instead of popping, at zero scroll-time cost and zero
  dependencies. All new motion is compositor-only (transform/opacity), ≤180ms, fill-mode
  `backwards` (no lingering layer), gated under `prefers-reduced-motion`, no `will-change`
  added, no color changes: fullscreen sheets rise 150ms (`.screen-arrive` on FullScreenSheet +
  subscribers/history roots); short groups stagger via pure-CSS `.arrive-group` (35ms steps,
  capped 140ms — report stat tiles, grant rows); the long subscriber list uses the IO-gated
  `Arrive` wrapper (one-shot IntersectionObserver per card, stagger-capped — evaluated and
  deliberately NOT applied app-wide: per-item IO during scroll costs more than it gives on
  2017 CPUs, so only the one truly-scrollable list uses it)); every dialog springs in via the
  single `ModalShell` choke point (150ms `cubic-bezier(0.34, 1.3, 0.64, 1)` scale3d overshoot
  + backdrop fade) with no JS spring loop; FlipNumber digits roll up into their tiles on change
  (130ms, wrapper carries the animation so the span's static offset never conflicts).
  Guard: `src/__tests__/gpuRenderingContract.test.ts` extended (7 new cases: compositor-only
  keyframes, spring curve, stagger cap, reduced-motion gate, will-change quota at 5 = 4 offline
  + 1 legacy debit arrow, ModalShell choke point, FlipNumber/Arrive wiring).

## Garage feed listener churn (owner debug export, 2026-12-02)

The owner's `?debug=1` export (`rq-debug-2026-12-02-17-02-51.json`, garage dashboard idle) captured
1,200 listener events in a 421ms window — every one an unregister/register pair of the SAME
`garages/{id}` key (~1,400 pairs/second), with zero Worker API calls in the session. That churn is
the wire-level signature behind the "constant 100–150 KB/s background drain" report: each
re-subscription of the last watch target tears the channel down and re-adds it, so the connection
never settles and every cycle re-pushes the garage doc. For contrast, the pre-F-4 exports of
Nov 19–20 show 3–13 registers over minutes.

Mechanism (all production wiring): every snapshot hands `setGarage` a new object; `handleLogout`
(useLogoutFlow) lists the `garage` object in its useCallback deps; `handleAccountRevoked` depends on
`handleLogout`; and the feed effect (useGarageSync/garageFeed.ts) listed `onAccountRevoked` in its
deps — so every snapshot re-rendered, changed the callback identity, re-ran the effect, and each
re-subscription delivered another cached snapshot (persistentLocalCache fires one per attach),
self-sustaining at render speed. Dating: the loop machinery is byte-identical between #908 (the
Dec 1 "fine" bundle) and #920 — it predates the fly-to-plate animation and the transport flag; the
#920 long-polling removal removed a real wire-level aggravator but not the churn.

Fix: the feed reads `onAccountRevoked` through a latest-ref; the subscription is keyed only by its
real target (`isAuthReady`, `view`, `garage?.id`, and the stable raw `setGarage` setter). Zero
behavior change otherwise — account-revoked detection still fires on the first fresh non-existence
snapshot under the same `accountRevokedRef` guard. Guard: `src/hooks/useGarageSync.listener-churn.test.tsx`
(two tests: a faithful production-wiring harness proving the storm and asserting ≤3 attaches for a
stable target; and a contract pin that changing only the callback identity never re-subscribes).
Verification method for the owner after deploy: with the dashboard open, the ?debug=1 DBG panel's
`مراقب الشبكة` verdict stays healthy and idle data drain stays ~0.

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

## Standing deploy behavior: D1 migrations ride every Production Gate deploy (2026-12-10)

Both deploy jobs in `production-gate.yml` run `wrangler d1 migrations apply rq --remote --config wrangler.deploy.toml` BEFORE `wrangler deploy`. It is idempotent (applied migrations are recorded in the database's `d1_migrations` table) and ordered migration-first: a failing migration aborts the deploy and leaves the previous Worker live, so a schema change can never ship without its column. This was added after PR #1064's `0002_pin_fast_hash.sql` merged green while the deploy pipeline had no migration step — production logins broke on `no such column: pinFastHash` until the hotfix PR #1065 landed.

## Firebase-to-D1 cutover runbook (Phase 5 of the Firebase-to-Cloudflare migration, 2026-12-07)

The one-shot data migration is driven by the `migration-cutover.yml` workflow (dispatch-only, main branch only). One dispatch performs: ensure the production D1 database (`rq`, location hint `weur` next to the Frankfurt-placed Worker) → apply `server/db/migrations` → export Firestore (read-only; nothing in Firestore is ever modified or deleted) → import into D1 (ids, timestamps, and PIN hashes preserved byte-for-byte; `INSERT OR REPLACE` batches, idempotent re-runs) → reconcile (per-collection counts, `SUM(credits)` per garage, carsInside vs inside-vehicle counts, idempotency-key counts; the job fails on any mismatch).

Setup (one-time): add the repository secret `FIREBASE_SERVICE_ACCOUNT_JSON` (Settings → Secrets and variables → Actions → New repository secret; paste the full service-account JSON — the same document configured as the Worker secret). Everything else is automated via wrangler with the existing `CLOUDFLARE_API_TOKEN`/`CLOUDFLARE_ACCOUNT_ID` secrets.

Evidence handling: this repository is public, so Actions logs and artifacts are world-readable. The full reconcile comparison table (per-garage money totals) is written to a runner-local file (`MIGRATION_RECONCILE_OUTPUT`) and deleted with the dump after the run; only the pass/fail line and counts appear in logs.

Fresh-start mode (pre-launch, agreed with the owner 2026-12-07): dispatching the workflow with the `fresh_start` checkbox ticked wipes every D1 table, then exports and imports ONLY `private_pins`, `system_config` and `admin_settings` (the admin PIN + panel settings lockboxes — the admin PIN keeps working unchanged), and verifies their row counts against the export manifest instead of running the full reconcile. Everything else (garages, vehicles, sessions, ledger history) starts empty on D1; Firestore remains untouched and is still the source of truth until the flip. Requires the same `confirm_firestore_source_of_truth` checkbox. Full-copy mode (both checkboxes unticked apart from the confirmation) remains available unchanged.

Ordering discipline: the flip (`DATA_BACKEND = d1` plus the real database id in `wrangler.deploy.toml`) is a separate merged PR deployed by the Production Gate — never this workflow. The workflow's checkbox ("Firestore is still the source of truth") must not be checked after the flip: Firestore freezes at flip time, and re-importing would overwrite live D1 rows with stale data. Rollback after a flip is worker-rollback.yml redeploying the last verified artifact by commit SHA (see docs/RELEASES.md); there is no Firestore code path anymore; `DATA_BACKEND` stays `"d1"`.
