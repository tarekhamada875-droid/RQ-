# RQ Hybrid APK — Final Plan & Agent Handoff

Status: **PLANNED, NOT STARTED.** Owner (Tarek) approved this plan; implementation has
a hard gate: **do not build until the owner says "go" in a message.**

## Owner rules (binding, learned this session)
- Speak **English only**, simple words. Report each item to the owner before starting the next.
- **One floor, no patches over patches** — delete old code as if it never existed; never patch over.
- PRs: stage files by path (never `git add -A`), HEREDOC title/body files,
  `gh pr create --repo tarekhamada875-droid/RQ- --head <branch> --title "$(cat /tmp/pr-title.txt)" --body-file /tmp/pr-body.md` — ready, not draft. PRs auto-merge after the green gate; then monitor
  `gh run list --branch main` for **Production Gate** success and tell the owner to fully close/reopen the app.
- Branches: `vibe/<slug>-98c983`, always from fresh `origin/main` (fetch first).
- Known sandbox-only failure `server/processTree.test.ts` never blocks.
- Full suite expectation: ~1140+ passed; admin suite 62/62.
- The owner cannot see sandbox files — everything is delivered via GitHub PRs and chat.

## Hard-won technical facts (verified this session)
- Latest Capacitor (v9) requires Node >= 24; sandbox has Node 22 → **use Capacitor v7.x** (7.6.11 verified working: `npm i -D @capacitor/cli@7 && npm i @capacitor/core@7 @capacitor/android@7`).
- Sandbox has **no Java** → generate the keystore and build APKs on **GitHub Actions** (ubuntu-latest has Java 21 + Android SDK). `keytool` was verified working via an Adoptium JRE tarball, but CI is the intended path.
- Capacitor CLI must run in a directory containing a `package.json` (create `mobile/package.json`).
- `npx cap add android` was verified working from `mobile/` with `webDir: '../dist'` (run `npx vite build` first).
- Worker CORS lives in `server/cloudflareWorker.ts` → `isAllowedWorkerOrigin` (hardcoded Set) — add the shell origins `https://localhost` and `capacitor://localhost`.
- API base URL: `src/api/apiUrl.ts getApiUrl()` returns relative `/api` on localhost hosts — must branch on `window.Capacitor?.isNativePlatform?.()` to return the absolute backend (`https://rq.tarekhamada875.workers.dev`, or `VITE_BACKEND_API_URL`).
- Service worker registration is in `index.html` (~line 102) — must be gated off inside the native shell (`window.Capacitor.isNativePlatform`) so an old SW cache never shadows newer bundled assets.
- A previous attempt was fully reverted — the repo is clean; do not assume any `mobile/` files exist.

## Locked owner decisions
- App name: **RQ** (placeholder confirmation pending — ask owner to confirm before first release), icon from `public/icons/icon-192.png` / `icon-512.png`.
- Distribution: owner hands APKs physically. **No Play Store / App Store.**
- Updates: screens/code ride inside new APKs; data syncs whenever signal appears.
- Renewal routing: request goes to **delegate + admin always** in the Requests tab; push delegate immediately; push admin immediately only if no delegate **or** unhandled after 24h.
- Morning report: **8:00 AM Cairo** — yesterday's total income, new garages, packages sold, garages expiring within 3 days. **Zero car-level data** (owner doesn't want to see cars).
- **NO referral features of any kind** (garage-to-garage or delegate) — explicitly dropped twice. Do not build, do not "improve" the existing nomination card without being asked.
- NO ticket printer, NO car photos, NO daily file backup — explicitly cut.

## The plan

### Phase A — the shell
1. `mobile/` Capacitor project: `capacitor.config.ts` with `appId: com.tarekhamada.rq`, `appName: RQ`, `webDir: '../dist'` — **bundled assets, NO `server.url` remote loading** (garages stay offline for weeks; the APK must boot with zero internet).
2. `mobile/package.json` (CLI requires it), run `npx vite build` then `npx cap add android`.
3. Icon: copy `public/icons/icon-192.png` into all `mipmap-*` densities as `ic_launcher.png` (+ `ic_launcher_round.png`).
4. `src/api/apiUrl.ts`: native-platform branch (absolute backend URL).
5. `server/cloudflareWorker.ts`: CORS Set += `https://localhost`, `capacitor://localhost`.
6. `index.html`: gate SW registration on `!window.Capacitor?.isNativePlatform`.
7. `mobile/android/app/build.gradle`: release signingConfig from env (`KEYSTORE_FILE`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`, `KEY_PASSWORD`); unsigned fallback keeps local builds working.
8. `.github/workflows/android-release.yml`: on push touching `mobile/**` + workflow_dispatch → setup-node 22 → `npm ci` → `npx vite build` → setup-java 21 (temurin) → decode `KEYSTORE_BASE64` secret to a temp file → `./gradlew assembleRelease` in `mobile/android` → upload APK artifact. Secrets to create once (owner's gh auth can `gh secret set`): `KEYSTORE_BASE64`, `KEYSTORE_PASSWORD`, `KEY_ALIAS`. Generate the keystore in a one-time workflow_dispatch run (keytool), download the artifact, `gh secret set`, then give the owner a private backup (gist or artifact) for Drive + USB. Losing the keystore = losing the app identity forever.
9. First-login behavior is already safe: notebook bootstraps from the server (`src/offline/onlineMoments.ts bootstrapNotebook`) — no data migration needed; garages open the old PWA once online before switching to flush unsent pages.

### Phase B — background sync (power #1)
1. `mobile/android/.../RqBackgroundSyncPlugin.java`: WorkManager periodic job (~15 min, network constraint, backoff) → wakes app with `sync_only` intent extra.
2. `mobile/.../MainActivity.java` + a flag read in `src/App.tsx`: on `sync_only`, run `runOnlineMoment(garageId)` (from `src/offline/onlineMoments.ts`) invisibly, then finish if launched only for sync.
3. Pending measure: define "diary pages not yet acked by the server" from notebook local state (`src/offline/`), expose it, render it as the app icon badge via the plugin after each sync (0 = nothing on this phone can be lost).

### Phase C — pushes + morning report (power #2)
1. `server/routes/pushRoutes.ts` (new): `POST /api/push/subscribe` (token + role binding). D1 table `push_tokens(token, role, entityId, createdAt, lastSeenAt)` + migration in `server/db/migrations/`.
2. FCM HTTP v1 from the Worker; service-account key in Worker secrets (never in code).
3. Morning report: extend `server/cloudflareWorker.ts scheduled()` + add a cron entry in `wrangler.deploy.toml [triggers]` at 8:00 Cairo (05:00 UTC) — compose from existing repos (`server/db/repos/garages.ts`, income repos), send to admin topic.
4. Expiry watch in the same cron: garages with `packageEndsAt` within 3 days → push delegate + admin (feeds Phase E).
5. Client: `src/services/pushService.ts` (new) — register token after login, role-aware topic; small settings entry "الإشعارات".

### Phase E — renewal requests (power #3 flow)
1. D1 table `renewal_requests(id, garageId, delegateId, createdAt, status open|handled, handledBy, handledAt)` + migration.
2. `server/routes/renewalRoutes.ts` (new): `POST /api/garage/renewal-request` — **one open request per garage** (lock until handled). On create: push delegate immediately; push admin immediately if no delegate (24h escalation handled by the cron).
3. Garage UI: `src/components/garage/dashboard/RenewRequestCard.tsx` (new) — button appears when `packageEndsAt` near/passed (already stamped in the notebook profile).
4. **Offline-proof (owner requirement):** tapped offline → queue in the notebook, flushed by Phase B sync **+** a 1-tap "إرسال عبر واتساب" fallback with a pre-filled message (wa.me deep link to delegate/admin).
5. Request appears in the admin Requests tab (existing system, see `server/adminPendingQueues.ts` + `src/components/admin/AdminRequestsView.tsx`).
6. Auto-close: hook in `server/db/writePort/packageWrites.ts` — charging the package flips open requests to `handled`.

### Phase F — testing & rollout
Unit tests per module (vitest, repo style) + web E2E green + CI APK build. Rollout: owner's phone → one old 2017 phone (WebView check) → one friendly garage → everyone. Each phase = its own PR(s) through the green gate.

## Build order
A → B → C → E → F. Report each phase to the owner in simple English before starting the next. **Do not start until the owner says "go".**
