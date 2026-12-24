# RQ project model

RQ is an Arabic-only garage-management PWA. Production architecture is Cloudflare Pages → Cloudflare Worker using Hono → Cloudflare D1 (SQLite). The backend is Cloudflare Workers only; the Node HTTP adapter and dual-runtime parity layer were removed on 2026-12-02 and must not be reintroduced. A dev-only local API harness (`tools/local-api-server.ts`, `npm run dev:api`) runs the same route graph under Node against a local in-memory D1 (better-sqlite3) for E2E tests and local development; it is never deployed.

## Active product model (owner decision 2026-12-19)

**Garages buy TIME, not credits.** Billing is a subscription-package model:

- The admin defines the catalog in `system_config.packages`: `{ name, days, priceEgp, availableToDelegates }` (limits in `server/domain/packages.ts`: max 20 packages, days 1–3650, price ≤ 1,000,000 EGP).
- Activating a package for a garage **extends `garages.packageEndsAt`** (`activatePackageDoor`, optimistic CAS retry — concurrent activations stack days, never overwrite).
- Expiry lands at the **Cairo midnight that ends the last covered day** (`packageExpiryFrom`) — never a mid-day cutoff. The Cairo business-day key has exactly one implementation, `shared/domain/cairoDate.ts` (the former server/frontend duplicates and their parity test were deleted 2026-12); every side — server doors, offline engine, dashboards — imports that one clock.
- Once expired, **new check-ins are refused** with `PACKAGE_EXPIRED`; **check-outs always work** (a car inside can always leave).
- A new admin-created trial garage is stamped the 2-day free trial (`trial_2d`, 0 EGP). Trial activation requires Admin and happens only on first approval when no package ID or expiry exists; updates never overwrite an existing paid package. Delegates cannot self-trial or set garage PINs (server-generated).
- Delegates onboard garages and sell packages via package requests: `POST /api/delegates/package-requests` → admin approve/reject. The approve door claims the request atomically (`pending → approved`), reverts to pending if activation fails, and requires an idempotency key (money path). A delegate-created garage earns its creating delegate **50 EGP for every 400 EGP of cumulative package spending**; there is no separate per-package commission. The bonus accumulates in the delegate's unsettled balance paid out via `POST /api/delegates/settle-account`.
- Referral identity fields (`referredByGarageId`, …) record the nomination. When garage B is nominated by garage A, each 10 paid days B buys after the nomination earns A 1 day, stacked onto A’s expiry. This is the only referral reward; free or pre-nomination purchases do not count.
- Garage check-in rates have one shared rule in `shared/domain/garageRates.ts`: an explicit zero means that check-in option is not offered, hourly-only, overnight-only, and two paid rates are valid, and creating or editing a garage with two zero rates is rejected. Offline sync preserves an explicit zero instead of replacing it with an old price; admin garage rows and details show the entered rates.
- Admin revenue tracking lives on package-sale rows and `GET /api/admin/income/summary|history`.

## The offline notebook (local-first, the phone is the visit truth)

The garage phone runs a **notebook** (`src/offline/`, IndexedDB, memory fallback): a local-first engine that is the ONLY place vehicle visits exist.

- Check-in, check-out, and entry deletion run **on the phone** and **never touch the server**. The server has no vehicle check-in/out routes and no per-visit writes.
- The engine runs the same canonical rules as the old server doors — `shared/domain/vehicleCheckIn.ts`, `vehicleCheckOut.ts`, `vehicleCost.ts` (including the 5-minute `VEHICLE_COST_GRACE_WINDOW_MS` zero-cost window) — one rule set, both sides.
- The dashboard's cars-inside counter reads the notebook directly (zero server reads, zero debounce), and RegistrationCard's red-checkout button is answered instantly by the Worker-confirmed echo (`knownInsideVehicles`, rebuilt only when the echo list itself changes). The old waiting mechanisms — the 3-second transaction lock and the counter's landing gate — are deleted as if they never existed; do not rebuild a delay floor on the money or counter paths.
- A finished visit **stays in the notebook** with status `outside` (deliberate difference from the server's delete-at-checkout rule): the notebook is the garage's private history store feeding its reports (`src/offline/notebookReports.ts` — today's counts, monthly revenue) and its reports screens. `GarageReportsView` uses only these notebook reports; a failed read shows a retryable error instead of permanent loading placeholders or a legacy `daily_stats` fallback.
- An active monthly subscriber's plate is **ignored at check-in**: subscriptions and vehicle tracking are separate systems, so there is no warning, no visit record, and no charge. Expired subscriber plates re-enter as regular paid cars. Subscriber records and renewals stay on the server unchanged.
- Entry deletion remains the always-available correction tool: any age, by the account that entered the car (`enteredBy*` fields, fail-closed when missing), irreversible, full-width red slide gesture.
- Notebook data lives **only on the device**. A wiped or lost phone loses the visit history — accepted owner decision. Mitigations shipped (2026-12): `navigator.storage.persist()` is requested on dashboard mount (blocks Chrome's automatic low-space eviction), and rose banners warn when persistence is refused or a wipe is detected (the `rq_notebook_ever_bootstrapped` localStorage flag survives an IndexedDB wipe; see `src/offline/storageHealth.ts`).
- Notebook initialization is fail-closed: durable storage is returned only after IndexedDB opens successfully, failed opens are retried on the next call, and memory fallback is limited to a missing or malformed IndexedDB API. Reads and writes surface storage failures; writes resolve only after their transaction commits, and aborts reject instead of reporting saved data.
- **Garage local backup & restore (2026-12-18, #1184)** — the owner-driven escape hatch for wipes and phone changes, 100% offline, pure PWA (the Android/APK route was cancelled; never rebuild it). In the dashboard drawer under إعدادات: **export** (`src/offline/backup.ts`) bundles the full notebook — profile + all car records (inside and outside) + subscribers — into one `.json` stamped with the garage ID and a format version, named `RQ-Backup-<garage>-<date>.json`; **download** saves the file to the phone; **restore** (`GarageBackupView`) accepts only same-garage, current-or-older version backups, previews the counts, and replaces the notebook only after an explicit confirm. WhatsApp sharing and the PWA share target are intentionally removed; restore uses the file picker. A last-backup reminder (amber past 7 days, `rq-last-backup-at` in localStorage) and the subscriptions-live-on-the-server note are shown on the same screen.
- Backup restore is fail-closed: metadata and car/subscriber records are validated before any write, and a car's `id` must equal its `plateNumberRaw`. IndexedDB writes derive that key from the plate, matching the memory store, so a malformed backup cannot create unreadable or stale car records. Subscriber date ranges use the shared calendar-date validator. Restore commits the profile, cars, and subscribers in one storage transaction; a failed commit leaves the previous notebook unchanged, and a null profile clears the old profile.

## Online moments — the only time the phone talks to the server

`useOnlineMoments` triggers one calm pass on dashboard mount, on reconnect, and on foreground (only when online). It never throws and never blocks the UI; a failed step retries on the next moment. The error boundary covers the entire pass, including notebook initialization, profile reads, and first-run bootstrap; failures are returned in the summary and retried on the next moment.

1. **Bootstrap (first run):** seed the notebook profile from the server — including the immutable `packageEndsAt`, the ONE money fact the phone keeps. No balance lives on the device, so double-counting money is structurally impossible.
2. **Flags + rates + expiry sync:** lock/suspend/delete state, hourly/overnight prices, and the package expiry. Both first-run bootstrap and later syncs copy `isDeleting` from the Worker; the notebook never forces it off, so the shared offline check-in/check-out rules enforce an active garage deletion. Never counts or revenue.
3. **Subscriber delta sync:** the phone sends its watermark (`subscribersSyncedAt`, server clock) and receives only rows changed since (`GET /api/garages/:id/subscribers/delta`) — upserts keyed by id, deleted ids read from the `subscriber_deleted` event ledger (no tombstone table), and the server's active count. A count mismatch or truncated deletions falls back to an uncapped full replace. First-ever sync is the same loop from watermark 0 — no caps anywhere. A failed page keeps the old watermark; the next moment retries cleanly.

A kill switch (`localStorage rq_local_first = '0'`) returns a garage phone to the online-only flow without a redeploy.

## Subscribers

Monthly subscribers are a garage subcollection (`subscribers` table): plate (immutable), owner name, start/end dates (Cairo day strings). Managed through `POST /api/subscribers/add|renew|update|delete` with idempotency keys; write doors stamp `updatedAt` so the delta sync works. Admin/delegates/garage-scoped reads go through the BFF paginated and delta routes; subscriber PII never leaves authorized garage scope.

## Engineering authority

- **The Worker is authoritative for** identity, role, garage scope, authentication, packages/money, subscriber records, system config, and delegate settlements. The browser renders server decisions and performs **zero direct database reads or writes** (BFF complete, PRs #926–#935).
- **The notebook is authoritative for** the garage's on-device visit history, today's counts, and revenue.
- Money mutations use D1 write doors with idempotency keys + request fingerprints and atomic conditional claims for reviewable state. Package activation, delegate settlement, subscriber lifecycle, garage creation, and delegate creation commit their idempotency claim/result and related writes in one atomic D1 batch; delegate update/delete commit their related writes atomically too, so a failed write cannot leave a partial entity, PIN, summary, event, or retry result. Settlement also uses a balance compare-and-swap to prevent concurrent double settlement. Retired fields (`credits`, `balance`, `billingModel`, …) are rejected by name on garage create/update.

## Data retention

- `activity_logs` is a ROLLING 30-DAY WINDOW (every write through `server/activityLogWriter.ts` stamps `expireAt`); the nightly cleanup deletes expired rows. Money/audit records live in package-sale rows and domain events, which never expire.
- The nightly cron uses four UTC ticks with the Cairo gate in `server/growthCleanup.ts`; the gate currently admits one effective run per day at Cairo 04:00 in the pinned winter/summer schedules. Each run shares a configurable hard-delete budget (default 1,200) across `session_index`, `idempotency_records`, `activity_logs`, and `rate_limits`; expired rows beyond the budget remain for later runs.
- The `events` ledger keeps only money notes (subscriber lifecycle incl. `subscriber_deleted` — consumed by the delta sync —, package ops, settlements, deletions). It is never swept by the app; retention/export for admin exists via `GET /api/admin/events/retention|export`.
- `daily_stats` and `maintained_summary` receive **no new writes** in the package model (legacy stock only); the notebook is the live source for visit aggregates.

## UX boundary

Arabic is the sole supported application language, RTL, Egyptian colloquial Arabic for garage-facing copy. Time is hidden from user-facing screens; server timestamps remain authoritative internally. Preserve the visual design and Egyptian license-plate identity.

- **Zooming is disabled product-wide** (owner decision, stated twice): no pinch, double-tap, or wheel zoom on any device or role — the `index.html` lock is intentional; `src/__tests__/zoomLockContract.test.ts` guards it.
- **Animations always play** — every `prefers-reduced-motion` gate was removed app-wide (owner decision 2026-12-13); do not re-gate.
- Brand orange `#FF7000` is the sole accent (orange = live/positive, slate = transitional, rose = problem). Dark mode is an ADMIN/DELEGATE opt-in only; the garage dashboard is ALWAYS light.
- The subscription card (`GarageSubscriptionCard`) shows days remaining — yellow at ≤ 5 days, red when expired — and the payment wallet number (`system_config.paymentWalletNumber`) when expired or low. **When the notebook profile exists, its expiry wins over the feed snapshot** so the display can never disagree with the enforcement while offline.
- **Admin contact numbers subpage (owner approved 2026-12-21):** Admin → Settings → Numbers is a dedicated subpage for editing `system_config.paymentWalletNumber` and `supportPhone`. The garage packages renewal card reads those values plus the session-scoped referring delegate contact. The Worker must confirm a save before the UI shows success.
- **Only the plate moves by default** (owner decision, stated repeatedly across 2026-12 live testing): the plate animation vocabulary is the app's entire motion system — the per-keystroke ghost flight from key to plate slot and the delete shrink (`src/components/garage/ghostFlight.ts`), and on check-in the plate copy falls into the cars-inside counter card and vanishes on landing, the counter adding up on that exact beat (`src/components/garage/plateFlight.ts`). Checkout plays no animation. Do not add motion anywhere else or re-add retired animations (arrival/stagger lists, checkout flutter, stamp effects). The garage packages renewal page is a bounded exception approved by the owner: its one-time card/price entrance, press feedback, and continuous renewal-arrow movement may use transform/opacity only; do not extend the exception to other pages or other repeating effects.
- The checkout receipt is an in-place transformation of the keypad strip (arm → confirm on the paper itself; the red slide under it deletes) — shown only when a price is actually due (a just-registered car shows only the delete button, no empty receipt space); the debit-arrow/credit-wall interaction vocabulary from the credits era is retired with it. Calculator semantics: tap → done → next; the furniture never moves while typing.

## Retired features — do not rebuild without explicit owner approval

- **The entire prepaid-credits system** (superseded 2026-12-19): single or three-bucket credit balances, EGP-to-credit rates and presets, 50–2,000 EGP grants, credit corrections, the empty-balance payment wall, debit-arrow feedback, trial-50-credits, the 10-credit referral reward, refund endpoints (`REFUNDS_NOT_SUPPORTED`), and payment-reference tracking.
- **Server-side vehicle check-in/out** — visits are notebook-local; those routes and their per-visit D1 writes no longer exist.
- **Server garage dashboard/report routes** (`dashboard-summary`, `reports/today-stats`, `reports/monthly-revenue`) — they served frozen `daily_stats` aggregates; removed 2026-12.
- **The live dashboard layer** (per-garage Durable Object rooms, WebSocket live tickets, live/reconnecting pills) — removed with the online visit flow.
- **Loading and offline decorations** (owner decision 2026-12-19): the gray `PageSkeleton` and the animated no-internet phone guide (`OfflineView`, including the pre-React copy in `index.html` and its CSS section) are retired "as if they never existed" — no screen may show a skeleton or an offline animation; lazy routes fall back to `null` and the app simply keeps rendering while offline. The "جاري التحميل..." initial-sync gate on garage reopen is a stale-data guard, not decoration, and stays.
- **WhatsApp sharing and the backup PWA share target** — removed at owner request; phone download and file-picker restore remain the only backup flow.
- Announcements, the invite feature (links/landing/requests — new garages are created by Admin/Delegates only), entry-type correction, checkout price override, old recharge/wallet workflows, the per-movement event diary, and the Firestore/Node-adapter runtimes.

New writes must reject retired fields; the server endpoints for these features no longer exist.
