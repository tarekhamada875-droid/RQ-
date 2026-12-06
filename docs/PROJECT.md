# RQ project model

RQ is an Arabic-only garage-management PWA. Production architecture is Cloudflare Pages → Cloudflare Worker using Hono → Firebase Authentication and Firestore. The backend is Cloudflare Workers only; the Node HTTP adapter and dual-runtime parity layer were removed on 2026-12-02 and must not be reintroduced. A dev-only local API harness (`tools/local-api-server.ts`, `npm run dev:api`) runs the same route graph under Node against the Firebase emulators for E2E tests and local development; it is never deployed.

## Active product model

Garage billing uses prepaid credits only. Admin confirms payment and grants credits through the Worker. Credit grants must be 50–2,000 EGP per operation (bigger amounts require multiple grants). The EGP-to-credit conversion rate is admin-configurable via `system_config/global.creditRate` (presets: 0.5, 0.65, 0.75, 0.8, 1, 2, 10 — `CREDIT_RATE_PRESETS` in `src/utils/creditRate.ts`). Default is 1 (1 EGP = 1 credit). A garage-level `creditRateOverride` on the garage document wins over the global rate wherever an effective price is displayed (for example, the payment-wall recharge sentence).

Each garage has a single credit balance, stored as the `credits` field on the garage document. The previous three-bucket model (paid / referral / trial) was collapsed into this single balance on 2026-10-29 by owner decision; the *kind* of every ledger entry is still recorded for audit, but there is only one live balance number. Credits do not expire.

Regular vehicle entry consumes 1 credit per car at check-in. Active monthly subscribers are **not checked in**: a check-in attempt on a subscriber plate is refused (client-side warning modal + error sound, and the Worker independently rejects it with `MONTHLY_SUBSCRIBER_NOT_CHECKED_IN`), the car is never recorded in the cars-inside list, and no credit is consumed. Subscriber renewal debits 1 credit per renewal from the single balance (owner decision, PR #725 — renewal costs the same as a regular check-in). The owner reaffirmed the refusal rule on 2026-11-27 (decision 1B); earlier text saying subscriber check-in was "free" described a retired behavior and must not be reintroduced.

Entry deletion is the owner's always-available correction tool (owner decision 2026-12-05, superseding the 2026-12-04 5-minute window, which is removed entirely): a regular entry can be deleted at ANY age after its server-recorded check-in by the account that entered the car (`enteredByEntityId` + `enteredByRole`, fail-closed when those fields are missing). There is no daily cap; deletion erases the visit and its receipt as if the car never existed (vehicle doc removed, today's counts and daily_stats decremented); the check-in credit is NEVER returned and refund endpoints answer 410 `REFUNDS_NOT_SUPPORTED`. Because deletion is irreversible, the receipt's delete button is two-step (tap, then a confirming tap, 10s auto-revert), same as checkout. The separate cost grace window `VEHICLE_COST_GRACE_WINDOW_MS` (5 minutes: a car checked out inside the window costs 0 EGP) is unchanged.

Entry-type correction (owner decision 2026-12-06, PR #999): the entrant garage account can switch an inside car between ساعة and مبيت without touching `entryTime` — only the tariff changes, so the clock keeps running from the original check-in. Entrant-only and fail-closed (same `enteredByEntityId`+`enteredByRole` authority as deletion); the vehicle must be `status: 'inside'` (409 `VEHICLE_ALREADY_OUTSIDE` otherwise) and the type must be `hourly` or `overnight` (400 `INVALID_VEHICLE_TYPE`); a same-type request is an idempotent no-op; counters (`carsInside`, `todayCount`, `daily_stats`) never move; every accepted change writes an `activity_logs` entry (`actionType: 'entry_type_change'`, previousType/newType) and the `vehicle_type_changed` domain event. The receipt exposes it as a two-step armed chip showing the target type with a live price preview (10s auto-revert).

Manual price override at checkout (owner decision 2026-12-06, PR #998): the checkout request may carry a `priceOverride`; the Worker bounds it to `0..computedCost` (finite, rounded to 2dp — a computed cost of 0 admits only 0, which also covers subscribers and the grace window), applies it through `decideVehicleCheckOut` so revenue uses the charged price, and answers 400 `PRICE_OVERRIDE_INVALID` on violation. Every override writes an `activity_logs` audit entry (`actionType: 'price_override'` with actor, plate, computedCost, chargedCost). The receipt exposes it as a discount-only dialog prefilled with the computed cost; the chip is hidden for subscribers and inside the grace window.

A new trial grants exactly 50 credits (added to the single balance as a `trial_grant` ledger entry; owner decision, PR #666). Trial credits are not cash revenue.

The referral reward is 10 credits (owner decision, PR #666), awarded once to the referring garage when the referred garage makes its first qualifying paid grant (≥ 500 EGP). The delegate commission is 100 EGP, awarded on a rolling 30-day recurring basis to the delegate when a garage they onboarded makes a qualifying paid grant (≥ 500 EGP) and no commission has been awarded in the past 30 days. Both fire on the same trigger; smaller first grants do not trigger either. Retries, later grants, and legacy recharge events do not create another commission or referral reward.

Read/write economy (owner decision, 2026-11-14, to stay on the Firestore free tier): garage reports (daily/monthly) and subscriber data load on demand when their screens are opened, not via always-on listeners; delegate and admin request polling follows the 90-second house rule (90s interval, 60s minimum gap, only while the tab is visible; previously 30 seconds, then 5 minutes); `system_config` is cached in localStorage with a silent fallback when storage is unavailable. Do not reintroduce always-on listeners or fast polling for these views.

Admin revenue (the EGP collected from garages for credits) is tracked separately on each garage doc as `totalAdminRevenue` and aggregated in the admin summary. Garage revenue (money collected from drivers at check-out, plus the monthly-renewal debit amount recorded as renewal income) is tracked separately as `totalRevenue` / `todayRevenue`.

The admin Income page (الدخل, owner decision 2026-11-23) shows the lifetime EGP collected from garages plus the paged history of paid grants, from a settings-tab sub-page. The lifetime total reads `admin_summary/global.totalAdminRevenue` (O(1), 1 read); the history reads `credit_ledger` with `kind=paid_grant` (50 rows per page, on demand only — no listener, no polling). On the first open the Worker performs a one-time alignment: `aligned = summary + max(0, sum of garage-doc totalAdminRevenue − summary)`, stamped as `incomeRecountAt` so it never runs twice; the total is never lowered by the alignment (money already received from deleted garages stays received, since garage deletion deliberately does not decrement the summary). New `credit_ledger` paid-grant entries stamp `garageName` so history rows need no per-row garage lookups. The history query requires the `credit_ledger (kind, occurredAt)` composite index from firestore.indexes.json; without it the endpoint returns `INCOME_HISTORY_INDEX_MISSING` instead of wrong data. Print/export for accounting is a planned follow-up (step 2).

All login PINs are exactly 5 digits. PIN resets are handled out-of-band: the garage owner contacts Admin by phone, and Admin resets the PIN through the Worker. New-garage PINs are generated server-side (`server/pinGeneration.ts`) and delegates never see or set them (2026-11-14); the new garage owner receives the PIN directly.

One login PIN may be live on several devices at the same time (owner decision 2026-11-29): logging in never claims or evicts another device's session, and changing a PIN kicks nobody — new logins simply require the new PIN while existing sessions stay bounded by the 24-hour idle expiry. Revocation is per device (the manual kick on the admin active-sessions screen, `DELETE /api/auth/sessions/:key`) or fleet-wide (`invalidate-all-sessions`); the per-device session documents are the only revocation record, and the entity doc keeps no session markers.

The nightly anonymous-account cleanup (stale anonymous auth uids, 30-day `lastLoginAt` cutoff) obeys the same session model: it never deletes a uid that still holds a session the Worker would honor right now (`isActive` with `lastActive` inside the 24-hour idle window, any role collection). A device in daily use is only token-refreshed after its first sign-in and can therefore look 30 days stale in the auth record while its session docs prove it is live — the session docs win, and the cleanup deletes nothing it cannot prove dead.

The per-movement event diary is retired (owner decision 2026-11-30, D2 stop-both + D5): check-in and check-out write no `garages/{id}/events` docs and no check-in/out `activity_logs` entries, and check-out **deletes the finished visit's vehicle document** instead of leaving a `status:'outside'` shell behind (legacy outside docs from before this decision age out via garage deletion). While a car is inside, its vehicle doc is the live visit record; after check-out the durable history is the transactional `daily_stats` and maintained-summary counters. Re-entry after a finished visit is a fresh visit (a missing vehicle doc is a new entry, never a blocked one). What remains in `events` are the money notes — refunds recorded before refunds were disabled, admin deletions, subscriber lifecycle, recharges, wallet top-ups, delegate settlements, commissions, and credit grants/requests — because they are part of the books; the surviving `activity_logs` notes (commissions, credit operations) are kept for the same reason. The admin `reconciliation` and `rebuild-projections` endpoints, the only readers of the movement diary, are removed with it; `recalculate-cars-inside` remains the counter healer, and `dashboard_summary/current` is no longer written or read (the stored-rebuild fallback is gone; the maintained daily summary is the single dashboard source).

Admin can apply credit corrections (positive to add, negative to subtract, cannot drive the balance below zero) outside the normal 50–2,000 EGP grant flow, for fixing mistakes. Each correction requires a typed reason and is recorded in the ledger as kind `correction_delta`.

Payment references were removed on 2026-10-29 by owner decision. Credit grants now require only an amount and a reason; the previous per-garage payment-reference uniqueness check and the `payment_reference_markers` collection are no longer used by new grants (legacy markers may still be cleaned up by garage deletion).

## Retired features

The following features have been removed from the product entirely:

- Announcements (create, delete, toggle, and garage-dashboard display) — removed.
- Packages / credit-bundle templates — removed. Credit grants use custom amounts only.
- Garage-level subscription billing, duration/capacity/weekly/monthly garage packages.
- Old recharge requests, wallet/top-up workflows, and the old two-day trial.
- Legacy commission paths (recharge-based, no 500 EGP threshold).
- Three-bucket credit balances (`creditBalance: { paid, referral, trial }`) — replaced by the single `credits` field on 2026-10-29. Browser writes to either `credits` or `creditBalance` are denied.
- Payment references on credit grants — removed on 2026-10-29. Grants now require only an amount and a reason.
- Recent-exit warning modal on the garage dashboard — removed 2026-11-14 (#755); check-out completes without the secondary warning step.

New writes must reject them. The server endpoints for these features no longer exist.

## Engineering authority

The Worker is authoritative for identity, role, garage scope, financial values, subscriber eligibility, counters, reports, and mutations. The browser renders server decisions and may provide optimistic feedback, but it cannot approve money, change balances, or make final eligibility decisions. The browser performs zero direct Firestore writes.

The BFF boundary is COMPLETE (PRs #926–#935, finished 2026-12): the browser uses the Worker for all application-data reads and writes and performs zero direct Firestore I/O — no `onSnapshot` listeners, no one-shot `getDoc`/`getDocs` reads in any client code path. `firestore.rules` are a fail-closed deny-all backstop against any regression. Do not reintroduce direct Firestore reads or writes in browser code; new client data paths go through authenticated, role-scoped Worker routes (`server/garageRoutes/` and siblings). Firebase Auth remains the browser-side identity provider; live sessions are the Worker's device-doc + `session_index` model.

For vehicle check-in and check-out, keep transaction controls visibly locked while the request is pending and for at least three seconds through the completion feedback. Do not present a vehicle, counter, credit, or revenue change as successful before Worker confirmation. After a confirmed check-in, animate the committed inside-car count first, then apply the committed credit balance so the five debit arrows follow the count motion; the full feedback sequence must finish before controls unlock. After a confirmed checkout, apply the committed vehicle removal and totals, return from the inside-vehicle list to the main dashboard, and animate the committed inside-car count downward. Realtime snapshots must not revert confirmed transaction values.

Multi-document business changes use Firestore transactions. Retried intents use idempotency keys and request fingerprints. Money notes, activity records, and ledgers are written transactionally by exactly one writer each (one fact, one write); counter copies are owned by the hot path and healed by `recalculate-cars-inside`, not by event-derived rebuilds (the movement diary those rebuilds read was retired on 2026-11-30).

Garage deletion is a multi-step process that also cleans up payment reference markers, credit ledger entries, activity logs, sessions, and private PINs.

### Data retention (2026-11-23, owner scale-readiness initiative)

The `activity_logs` collection is a ROLLING 30-DAY WINDOW used by the garage dashboard's live "today's transactions" list and the admin daily-report modal. Long-term aggregates (counts, revenue) live in `garages/{garageId}/daily_stats/{dateId}`, which is permanent and never TTL'd.

Growth math at the owner's stated scale ceiling (700 garages × 1,000 cars/day): ~700K check-out activity_logs writes/day → ~21M docs steady-state in the 30-day window → ~3-5 GB storage. Without TTL, activity_logs would grow forever (~100 GB/year) and historical-day report reads would drift toward expensive full scans.

Every Worker write to `activity_logs` MUST go through `server/activityLogWriter.ts:buildActivityLogEntry()`, which attaches `expireAt: timestamp + 30 days`. The Firestore TTL policy on the `expireAt` field auto-deletes expired entries (typically within 72 hours of the expireAt timestamp, per Firestore's documentation).

One-time operator setup (NOT part of `firebase deploy`): the TTL policy on the `activity_logs.expireAt` field must be configured via the gcloud CLI or Firebase console. The command (run once per database):
```
gcloud firestore fields ttls update \
  --collection-group=activity_logs \
  --field=expireAt \
  --enable-ttl
```
Verify with `gcloud firestore fields ttls list --collection-group=activity_logs`.

Entries that must NOT expire (audit logs for legal/finance records) should live in a different collection — `activity_logs` is for live + recent operational visibility only. The current `actionType` set (check_out, credit_grant, credit_correction, credit_referral_award, delete_refund — the legacy name kept for today's zero-amount delete audit since refunds are disabled, garage_delete, create, price_override, entry_type_change) all qualify as recent operational visibility; none are legal/finance records (those live in `credit_ledger` and `admin_summary`, neither of which has a TTL).

## UX boundary

Arabic is the sole supported application language. Keep user-facing interface copy Arabic-only and use RTL layout across active roles, screens, dialogs, and shared feedback. Garage-facing dashboard copy uses Egyptian colloquial Arabic rather than Modern Standard Arabic (2026-11-14); keep new garage-facing strings in dialect. Time is hidden from user-facing screens; server timestamps remain authoritative internally.

Preserve the existing visual design, Egyptian license-plate identity, mobile/desktop layout, and role flows. Keep plate identifiers, PINs, IDs, and numeric entry readable in their appropriate direction.

The garage monthly revenue card is deliberately minimal (owner decision, 2026-11-16, #760): a label, the big Arabic-Indic number, and the currency — no decorative icon and no data-coverage note. A regression test (`GarageReportsView.monthly.test.tsx`) enforces this; do not re-add the removed elements.

The credit-debit falling-arrows feedback on the garage balance card always plays, regardless of the device's reduced-motion/animation settings (owner decision, 2026-11-16): do not gate `.credit-debit-arrow` behind `prefers-reduced-motion` or any equivalent JS check. The red balance/border state remains as the non-motion cue.

The debit feedback costume is the "digital rain" look (owner decision, 2026-11-17, picked as option 4 of the debit-looks-v2 demo): each of the five frozen tracks carries an ultra-thin rose light streak (`.credit-debit-rain`) plus a fainter thin companion (`.credit-debit-rain-thin`, `.credit-debit-arrow-thin`) that starts a beat later. The fall keyframes, track positions, and center-out delays did not change, and the red balance/border state is untouched. Do not reintroduce the old arrow icon.

Zooming is disabled product-wide (owner decision, stated twice, reconfirmed 2026-11-21): no pinch-zoom, no double-tap zoom, no wheel/trackpad zoom, on any device or role. The lock in `index.html` is intentional product behavior, not a bug — see AGENTS.md "Permanent owner decisions".

The empty-balance payment wall (owner decisions 2026-12-04, PRs #949/#954/#955/#958/#959): when `isBalanceDepleted` (prepaid credits enabled and garage `credits` <= 0), `SmartActionPrompt` renders ABOVE the registration card — it never replaces it, and check-out is never blocked (check-out never debits credits). The wall hides while the plate keyboard is open. At 0 credit the check-in buttons (ساعة / مبيت) are hidden entirely (the keyboard stays mounted); subscriber plates were already rejected on the normal screen for both check-in and check-out, so this hiding is safe. The wall's recharge sentence states the real money-to-credit ratio — "أبعت مبلغ ١٠٠ج علشان تشحن N سيارة" — priced at the garage's effective rate (garage `creditRateOverride` → global `creditRate` → 1) with the same rounding as the Worker's grant math, plus the critical caption "محفظة فقط" under the dashed wallet number (no wallet icon). The balance card shows warning pills at <= 50 credits (amber, "رصيدك بيخلص · اشحن الآن") and <= 10 credits (rose, "آخر رصيد · اشحن الآن") via the single-truth thresholds `LOW_CREDIT_WARNING_THRESHOLD` / `CRITICAL_CREDIT_THRESHOLD`.

The checkout receipt is an in-place transformation of the keypad strip (owner decision 2026-12-05, PRs #976–#985, #998, #999): when a typed plate is inside, the receipt replaces the keypad content instead of opening a modal — giant sun-readable price with the currency to its LEFT, highlighted duration pill, a tiny cash-receipt arrival header, and a detached action rail on the LEFT (RTL) standing outside the paper (delete on top, checkout underneath) with two-step arm buttons (grow + pop + halo). Reflex taps right after the receipt appears are swallowed by a 700ms tap-guard (#981); inside the 0-price grace window the checkout button is not rendered at all — delete stands alone as the exit (#985).

Design contracts (owner decisions 2026-12-05, PRs #974/#993/#975/#991): light mode only — the dark mode toggle was removed by owner decision and must never be re-added; brand orange `#FF7000` is the sole accent (gold and emerald are purged from the entire project); the garage and admin headers are density-slimmed for 4–5 inch screens; every animation obeys the GPU rendering contract (transform/opacity only, no layout-thrashing properties, respect 2017 Android 2–3GB RAM devices).
