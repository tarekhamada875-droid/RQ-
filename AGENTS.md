# RQ engineering safeguards

Current product rules live in `docs/PROJECT.md`.

- Preserve the current UI/UX, Arabic-only behavior, Egyptian license-plate identity, RTL layout, and responsive behavior unless explicitly approved otherwise.
- The Worker/API is authoritative for authentication, authorization, garage scope, money (subscription packages), subscriber records, and system config. The garage phone's notebook (`src/offline/`) is authoritative for the garage's on-device visit history, counts, and revenue — the server never receives vehicle visit data, and no server code may reintroduce per-visit writes.
- The production backend is Cloudflare Workers only (`server/cloudflareWorker.ts`, deployed from `dist/worker.js`). The Node HTTP adapter, the Node dev server, and dual-runtime parity layers were removed on 2026-12-02; do not reintroduce production Node runtime code or parity suites. The one sanctioned exception is the dev-only emulator harness `tools/local-api-server.ts` (`npm run dev:api`), used by the E2E browser smoke and local development; it must not gain deployment paths, production duties, or a duplicate route graph.
- Use D1 write doors (guarded sequential statements with INSERT-ON-CONFLICT idempotency) for multi-document business mutations and idempotency for retried user intents. Package activation uses one atomic D1 batch for its idempotency claim/result and related writes, with guards so retries cannot duplicate them. D1 has no interactive transactions — the idempotency-key UNIQUE claim is the concurrency guard.
- Never trust role, garage, amount, package, or financial fields supplied by the browser without server validation. Only the server writes package state; the phone learns only the immutable expiry date.
- Use one canonical business rule instead of competing client/server or legacy runtime paths.
- Use validated Cairo calendar-date helpers for date-only business values.
- Do not expose subscriber PII from lookup or diagnostic endpoints.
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
- **Server garage dashboard/report routes** (`dashboard-summary`, `reports/today-stats`, `reports/monthly-revenue`) — they served frozen `daily_stats` aggregates; the notebook feeds garage reports.
- **The live dashboard layer** (Durable Object rooms, WebSocket tickets), announcements, the invite feature, entry-type correction, checkout price override, and old recharge/wallet workflows.

`POST /api/activity-logs/add` is a deliberate 403 tarpit (`SERVER_GENERATED_ONLY`) — keep it; it is not dead code.

## Permanent owner decisions (never reverse without a fresh explicit owner request)

These are owner-made product decisions, stated more than once. A future session must treat them as settled contract, not as audit findings.

- **Only the plate moves by default** (owner decisions across 2026-12 live testing, reaffirmed after each animation round). The app's motion system is exactly: the per-keystroke ghost flight and delete shrink (`src/components/garage/ghostFlight.ts`), and the check-in plate-fall into the cars-inside counter (`src/components/garage/plateFlight.ts`). Checkout plays nothing. Never add animations elsewhere, and never resurrect the retired arrival/stagger, checkout-flutter, or stamp animations — owner explicitly rejected them. The garage packages renewal page is a bounded exception approved by the owner: its one-time card/price entrance, press feedback, and continuous renewal-arrow movement may use transform/opacity only; do not extend the exception to other pages or other repeating effects.
- **The Cairo business day has one clock**: `shared/domain/cairoDate.ts`. The former duplicate implementations and their parity test are deleted; a contract test pins the single copy's Cairo-midnight and DST behavior. Do not create a second date-key helper anywhere.
- **No waiting floors on hot paths**: the transaction-lock 3-second floor and the counter's landing gate were deleted as if they never existed (owner decisions after live testing). Never reintroduce artificial delays on check-in, checkout, delete, or the counter.
- **Zoom is forbidden in RQ** (owner stated this twice — previously, and reconfirmed 2026-11-21). Users must never be able to zoom the app: no pinch-zoom, no double-tap zoom, no trackpad/wheel zoom, on any device or role. The lock lives in `index.html` (viewport `user-scalable=no` + `maximum-scale=1`, the inline gesture/wheel blocker script, and the `touch-action: pan-x pan-y` rule on `html, body`). Do not remove or weaken any part of it, and never introduce zoom in new views, modals, or components. `src/__tests__/zoomLockContract.test.ts` fails the build if the lock disappears. Audits and cleanups must record this lock as intentional — never as a bug, dead code, or an accessibility regression.
- **Install must always produce a real app, never a shortcut** (owner demand 2026-12-26: "fix it for ever — under any circumstances"). The Chrome-shortcut trap hit twice: pre-#1164 the manifest shipped SVG-only icons (WebAPK minting rejects SVG), and until 2026-12-17 the SW precache served `manifest.json` cache-first, so devices running an old worker kept feeding Chrome a stale manifest that froze the installability check. The manifest is now PNG-only with pinned identity (`id`/`scope` = "/"), and the manifest is served network-first, never precached. `src/__tests__/pwaInstallContract.test.ts` fails the build on any regression, and the live release smoke verifies installability (manifest checklist, real PNG icons, SW, install hooks) against production after every deploy. Never add SVG to manifest icons, never put `manifest.json` back into the precache, never weaken `display: standalone`, and treat any "Install makes a shortcut" report as a live installability regression first.

## Owner test-and-handoff cycle

- Work with one coding agent at a time and one bounded change at a time. Do not start parallel implementation tasks. Each fresh agent must first read `README.md`, this file, `docs/PROJECT.md`, and `docs/SECURITY.md`. Use audit/test reports as evidence, not as permission to expand scope.
- Before editing, confirm this is `tarekhamada875-droid/RQ-`, fetch current `origin/main`, check the working tree and open PRs, and start from a clean branch based on current `main`. Do not trust commit hashes, deployment claims, or branch status copied from an earlier chat/handoff; verify them again. **After every squash merge, create a fresh branch from updated `main` for the next change — never push new commits to a branch whose PR has already merged.**
- Treat `docs/PROJECT.md` as the approved product contract and this file plus `docs/SECURITY.md` as engineering/security constraints. Current source and tests show what is implemented; historical audit reports are evidence only. If sources conflict or product behavior is unclear, explain the exact conflict and ask the owner before making a product or security decision.
- The owner is not a required reviewer or manual test gate. The agent must run the repository's required automated checks, open a focused PR, and allow the existing `verify`/Production Gate to decide whether it can auto-merge. Never remove or bypass that automated gate to avoid waiting; it protects `main` from untested changes. Do not wait for the owner to approve or manually test before merge or before continuing to the next bounded change.
- Once the required checks and merge reach a final state, give the owner a short plain-language summary. If the owner voluntarily reports a problem, investigate and address it as the next bounded task.
- Do not send a completion response while a required check or merge is pending. Refresh the PR/check state and wait until it is merged or reaches a terminal failure/closed state. Report only verified final facts. If a gate fails, explain the failure plainly and fix it; do not present pending status as completion or ask the non-technical owner to diagnose CI.
- If the owner reports a problem, ask only for useful details: which test link/environment they used, device/browser, numbered steps, what they expected, what happened instead, and an optional screenshot or visible error. Tell them to hide passwords, PINs, access codes, tokens, customer names/phone numbers, and vehicle/customer records. Never ask for secrets or real customer data in chat.
- Prepare any technical debugging evidence yourself. Share only the small sanitized details needed to explain the result (commit/preview version, relevant error, and reproduction steps); do not burden the owner with raw logs or ask them to create a debugging file.
- **Always-on continuity is mandatory.** After every bounded task, material repository/project change, owner decision, or audit finding that changes what is safe or next, update the existing canonical document before switching tasks or ending the session. Never leave important project state only in chat, and do not create a separate handoff/history file. Keep volatile branch, pull-request, check, and deployment state out of durable notes; verify it live at the next session or handoff.
- Git and PR operations use the connected GitHub App integration. Never paste, request, or handle Personal Access Tokens in chat. If a token is ever genuinely required, use a fine-grained token kept in the environment — never in tracked files or chat.

For each bounded change: add a focused regression test, implement only the selected scope, run the focused tests and `npm run ci:check` (which includes the maintainability check), inspect `git diff --check`, use a focused branch and pull request, wait for required gates, and report the actual status plainly. Stop after the selected task.
