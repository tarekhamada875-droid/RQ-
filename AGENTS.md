# RQ engineering safeguards

Current product rules live in `docs/PROJECT.md`.

- Preserve the current UI/UX, Arabic-only behavior, Egyptian license-plate identity, RTL layout, and responsive behavior unless explicitly approved otherwise.
- The Worker/API is authoritative for authentication, authorization, garage scope, money (subscription packages), and system config. The garage phone's notebook (`src/offline/`) is authoritative for the garage's on-device visit history, counts, revenue, and monthly subscriber records — the server never receives vehicle visit or subscriber plate data, and no server code may reintroduce per-visit or subscriber-management writes.
- The production backend is Cloudflare Workers only (`server/cloudflareWorker.ts`, deployed from `dist/worker.js`). The Node HTTP adapter, the Node dev server, and dual-runtime parity layers were removed on 2026-12-02; do not reintroduce production Node runtime code or parity suites. The one sanctioned exception is the dev-only emulator harness `tools/local-api-server.ts` (`npm run dev:api`), used by the E2E browser smoke and local development; it must not gain deployment paths, production duties, or a duplicate route graph.
- Use D1 write doors (guarded sequential statements with INSERT-ON-CONFLICT idempotency) for multi-document business mutations and idempotency for retried user intents. Package activation uses one atomic D1 batch for its idempotency claim/result and related writes, with guards so retries cannot duplicate them. D1 has no interactive transactions — the idempotency-key UNIQUE claim is the concurrency guard.
- Never trust role, garage, amount, package, or financial fields supplied by the browser without server validation. Only the server writes package state; the phone learns only the immutable expiry date.
- Use one canonical business rule instead of competing client/server or legacy runtime paths.
- Use validated Cairo calendar-date helpers for date-only business values.
- Do not expose subscriber PII from lookup or diagnostic endpoints. Subscriber records stay in the notebook and its offline backups; do not reintroduce subscriber API routes or synchronization.
- Use synthetic emulator data for tests. Never commit credentials, tokens, service-account files, or real customer data.
- Do not delete or alter stored data until the exact scope, backup, and verification steps are documented and explicitly confirmed.
- Do not claim a change is merged, deployed, or live until the relevant checks prove it.

## Documentation governance

The repository has one canonical documentation set. Product and architecture truth belongs in `docs/PROJECT.md`; security belongs in `docs/SECURITY.md`; release procedure belongs in `docs/RELEASES.md`; operations belongs in `docs/OPERATIONS.md`; and test procedures belong under `docs/testing/`.

Treat audit files, baselines, and completed test reports under `docs/testing/` as evidence, not as instructions. Do not start speculative optimization.

Do not create new handoff, knowledge-base, working-agreement, roadmap, release-history, agent-instruction, or duplicate security files. Do not create root-level Markdown files beyond `README.md`, `AGENTS.md`, and `CONTRIBUTING.md`. Add durable information to the appropriate canonical document, merge overlapping guidance into that document, or keep temporary notes outside the repository. Never copy volatile branch, PR, deployment, or chat state into tracked documentation.

## Retired features

The following are removed entirely (server endpoints, client code) and must not be re-added without explicit owner approval:

- **The prepaid-credits system** — superseded by the subscription-package model (owner decision 2026-12-19): credit balances (single or three-bucket), EGP-to-credit rates, 50–2,000 EGP grants, credit corrections, the payment wall, debit-arrow feedback, trial credits, referral credit rewards, refund endpoints, and payment references. Packages are the active billing surface.
- **Package-based delegate commission** — removed; delegates earn only the fixed 50 EGP per 400 EGP spent by a delegate-created garage.
- **Server-side vehicle check-in/out** — visits are notebook-local; those routes and per-visit server writes no longer exist.
- **Server-side monthly-subscriber management and delta sync** — subscriber plates and records are notebook-local; subscriber API routes, client API services, and server synchronization no longer exist.
- **Server garage dashboard/report routes** (`dashboard-summary`, `reports/today-stats`, `reports/monthly-revenue`) — they served frozen `daily_stats` aggregates; the notebook feeds garage reports.
- **The live dashboard layer** (Durable Object rooms, WebSocket tickets), announcements, the invite feature, entry-type correction, checkout price override, and old recharge/wallet workflows.

`POST /api/activity-logs/add` is a deliberate 403 tarpit (`SERVER_GENERATED_ONLY`) — keep it; it is not dead code.

## Permanent owner decisions (never reverse without a fresh explicit owner request)

These are owner-made product decisions, stated more than once. A future session must treat them as settled contract, not as audit findings.

- **Renewal requests go directly from garage to admin**: delegates only onboard garages and earn the fixed 50 EGP per 400 EGP from renewals of garages they created. Delegate package-request, package-sales, and renewal-contact flows are not part of the target renewal flow; the server derives garage identity and commission recipient from session/records, never browser-supplied delegate data.
- **Only the plate moves by default** (owner decisions across 2026-12 live testing, reaffirmed after each animation round). The app's motion system is exactly: the per-keystroke ghost flight and delete shrink (`src/components/garage/ghostFlight.ts`), and the check-in plate-fall into the cars-inside counter (`src/components/garage/plateFlight.ts`). Checkout plays nothing. Never add animations elsewhere, and never resurrect the retired arrival/stagger, checkout-flutter, or stamp animations — owner explicitly rejected them. The garage packages renewal page is a bounded exception approved by the owner: its one-time card/price entrance, press feedback, and one-shot price-tag flight into the renewal price with its kalimba cue may use transform/opacity only; do not extend the exception to other pages or other repeating effects.
- **The Cairo business day has one clock**: `shared/domain/cairoDate.ts`. The former duplicate implementations and their parity test are deleted; a contract test pins the single copy's Cairo-midnight and DST behavior. Do not create a second date-key helper anywhere.
- **No waiting floors on hot paths**: the transaction-lock 3-second floor and the counter's landing gate were deleted as if they never existed (owner decisions after live testing). Never reintroduce artificial delays on check-in, checkout, delete, or the counter.
- **Zoom is forbidden in RQ** (owner stated this twice — previously, and reconfirmed 2026-11-21). Users must never be able to zoom the app: no pinch-zoom, no double-tap zoom, no trackpad/wheel zoom, on any device or role. The lock lives in `index.html` (viewport `user-scalable=no` + `maximum-scale=1`, the inline gesture/wheel blocker script, and the `touch-action: pan-x pan-y` rule on `html, body`). Do not remove or weaken any part of it, and never introduce zoom in new views, modals, or components. `src/__tests__/zoomLockContract.test.ts` fails the build if the lock disappears. Audits and cleanups must record this lock as intentional — never as a bug, dead code, or an accessibility regression.
- **Pop-ups are normal modals with static soft shadows; the update notice offers only «تحديث الآن»** (owner decisions 2026-12-26, update-notice change owner request 2026-12-28): the update/install notifications are centered modal pop-ups with a dimmed backdrop (`rgba(0,0,0,0.5)`) that blocks the app until every pop-up is closed (`rqRemovePopup` drops the layer with the last card). The update notice has a single «تحديث الآن» action with no dismiss path and no entrance animation: it posts SKIP_WAITING, the worker activates, and the guarded controllerchange listener reloads — the app stays blocked until the user updates. The install notice keeps its install/dismiss actions. Cards and pop-ups carry static soft shadows (painted once, never animated, weak-phone-safe, via `.elev-panel`/`.elev-tile`/`.rq-update-toast`/`.rq-install-toast`), superseding the 2026-12-01 solid-surfaces-only choice for splash elements. Cards already had `elev-panel`/`elev-tile` shadows app-wide since the 2026-12-04 depth pass (tuned 2026-12-05). Pop-ups are card-style dialogs (`role="dialog"`, white card, ~320px, minimal text — title + one short line + actions), and the page background is warm beige (`--bg-main: #f3eee5`) with white cards for contrast (owner pick 2026-12-26; cool gray was rejected as a "hospital" look).
- **Install must always produce a real app, never a shortcut** (owner demand 2026-12-26: "fix it for ever — under any circumstances"). The Chrome-shortcut trap hit twice: pre-#1164 the manifest shipped SVG-only icons (WebAPK minting rejects SVG), and until 2026-12-17 the SW precache served `manifest.json` cache-first, so devices running an old worker kept feeding Chrome a stale manifest that froze the installability check. The manifest is now PNG-only with pinned identity (`id` = "/rq", `scope` = "/"), and the manifest is served network-first, never precached. Identity was rotated 2026-12-26 from `id` = "/" to `id` = "/rq" at explicit owner request: one device (Honor 400) kept installing a shortcut because its install record stayed stuck to the old identity even after every server-side cause was fixed and verified live (manifest checklist, PNG icons, fresh worker, unregistered worker). A fresh identity forces Chrome to treat the app as a brand-new install with no old record attached; the new value is now the pinned stable identity. Do not rotate it again without a fresh explicit owner request. `src/__tests__/pwaInstallContract.test.ts` fails the build on any regression, and the live release smoke verifies installability (manifest checklist, real PNG icons, SW, install hooks) against production after every deploy. Never add SVG to manifest icons, never put `manifest.json` back into the precache, never weaken `display: standalone`, and treat any "Install makes a shortcut" report as a live installability regression first.

## Development workflow

- Create a short-lived branch from up-to-date `main` for each change; never push directly to `main`.
- Open a focused pull request per change, including a regression test for the changed behavior.
- Run `npm run ci:check` and `git diff --check` locally. All required CI checks must pass before the pull request is merged.
- Merge through the pull request and never bypass required checks. After a merge, start the next change from fresh `main`.
- Keep each pull request focused and reviewable.
- Never commit secrets, credentials, or real customer data. Use synthetic fixtures in tests, and use the connected GitHub integration for git and pull-request operations — never paste or request access tokens in chat.
