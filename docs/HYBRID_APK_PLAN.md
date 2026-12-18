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
- Morning report: **8:00 AM Cairo** (Egypt has DST - never hardcode 05:00 UTC; trigger at both 05:00 and 04:00 UTC and let the handler keep only the one where Cairo time is 08:00, via `shared/domain/cairoDate`) — yesterday's total income, new garages, packages sold, garages expiring within 3 days. **Zero car-level data** (owner doesn't want to see cars).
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
3. Pending measure - the one genuine unknown; investigate first, design second:
   - Read `src/hooks/useGarageSync/garageFeed.ts` + `src/offline/onlineMoments.ts` to find the exact ack signal (likely the server feed cursor / `subscribersSyncedAt`).
   - If no unsent-queue exists in the notebook, ADD one: `pendingOps` in `src/offline/types.ts` + the memory + IndexedDB storage trio (same pattern as existing stores), appended on check-in/check-out, cleared on server ack.
   - Do NOT invent a proxy number (e.g. "cars not synced") - the owner wants the true count.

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
4. **Offline-proof (owner requirement):** tapped offline → queue in the notebook, flushed by Phase B sync **+** a 1-tap "إرسال عبر واتساب" fallback with a pre-filled message (wa.me deep link). OPEN DECISION in implementation: the garage phone needs the delegate/admin phone number for wa.me - check whether the garage doc read path already exposes it (`server/db/repos/garages.ts`); if not, add it there. Never hardcode numbers.
5. Request appears in the admin Requests tab (existing system, see `server/adminPendingQueues.ts` + `src/components/admin/AdminRequestsView.tsx`).
6. Auto-close: hook in `server/db/writePort/packageWrites.ts` — charging the package flips open requests to `handled`.

### Phase F — testing & rollout
Unit tests per module (vitest, repo style) + web E2E green + CI APK build. Rollout: owner's phone → one old 2017 phone (WebView check) → one friendly garage → everyone. Each phase = its own PR(s) through the green gate.

## Build order
A → B → C → E → F. Report each phase to the owner in simple English before starting the next. **Do not start until the owner says "go".**


---

# A-to-Z Runbook (baby steps for the implementing agent)

The plan above says WHAT. This section says exactly HOW, command by command. Follow it top to bottom; do not skip steps, do not reorder. Every command was verified in this repo's sandbox unless marked OTHERWISE. Rules: one PR per phase; PRs merge to main only after the green gate; never edit generated folders (mobile/android) by hand except where told; no referral features anywhere (dropped by owner twice - never build).

## Phase A, Step 0 - branch and build

```bash
git checkout main && git pull origin main
git checkout -b vibe/hybrid-apk-shell-<suffix>
npx vite build
```

`dist/` must exist before `cap add android`. Never commit `dist/`.

## Phase A, Step 1 - install Capacitor (v7, NOT latest)

Capacitor 9 requires Node >= 24; this repo's CI/sandbox runs Node 22. Verified working: 7.6.11.

```bash
npm i -D @capacitor/cli@7
npm i @capacitor/core@7 @capacitor/android@7
```

## Phase A, Step 2 - mobile workspace files

Capacitor CLI demands a `package.json` in its cwd, and the webDir must point at the repo's `dist/`. Create `mobile/package.json`:

```json
{ "name": "rq-mobile", "private": true, "version": "1.0.0" }
```

Create `mobile/capacitor.config.ts`:

```ts
import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.tarekhamada.rq',
  appName: 'RQ',
  webDir: '../dist',
};

export default config;
```

OWNER DECISION PENDING: app display name "RQ" - confirm with owner before Phase A merge.

## Phase A, Step 3 - generate the native shell

```bash
cd mobile
npx cap add android
cd ..
```

This creates `mobile/android/`. Commit it (it is the one generated folder that IS committed). Do not run `cap sync` without `dist/` present.

## Phase A, Step 4 - app icon

Copy `public/icons/icon-192.png` over `mobile/android/app/src/main/res/drawable-*/ic_launcher*.png` (Capacitor generates these densities; overwrite each). Vector/adaptive-icon polish is optional later; a correct 192px launcher icon is enough for Phase A.

## Phase A, Step 5 - apiUrl native branch

`src/api/apiUrl.ts`, function `getApiUrl`: add the Capacitor native branch BEFORE the localhost dev branch:

```ts
if (typeof window !== 'undefined' && 'Capacitor' in window) {
  const cap = (window as any).Capacitor;
  if (cap?.isNativePlatform?.()) {
    return 'https://rq-acg.pages.dev';
  }
}
```

(Exact existing code style / env fallbacks: read the file first and blend in. The point: a native APK must never compute a URL from `window.location`, which inside the WebView is `https://localhost`.)

## Phase A, Step 6 - worker CORS

`server/cloudflareWorker.ts`, `isAllowedWorkerOrigin`: allow the Capacitor WebView origins `https://localhost` and `capacitor://localhost` alongside the existing pages.dev/origin list. Keep the exact list style already used there.

## Phase A, Step 7 - no Service Worker inside the APK

`index.html` (~line 102) registers the SW. Gate it: skip registration when `window.Capacitor?.isNativePlatform?.()`. The APK ships its UI inside the binary; the SW only fights it for control.

## Phase A, Step 8 - CI build + signing (no Java in sandbox - OTHERWISE: this runs on GitHub CI, not locally)

One-time keystore generation, run by the OWNER from GitHub UI (Actions > "Generate Android keystore" > Run workflow) after you add this workflow `mobile/.github/workflows/android-keystore.yml` (note: workflows must live in the REPO ROOT `.github/workflows/`, not inside mobile/ - put it at `.github/workflows/android-keystore.yml`):

```yaml
name: Generate Android keystore
on:
  workflow_dispatch:
jobs:
  gen:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/setup-java@v4
        with: { distribution: temurin, java-version: '21' }
      - run: |
          keytool -genkeypair -v -keystore rq.keystore -alias rq \
            -keyalg RSA -keysize 2048 -validity 10000 \
            -storepass "$STORE_PASS" -keypass "$STORE_PASS" \
            -dname "CN=RQ"
        env: { STORE_PASS: '${{ secrets.KEYSTORE_PASSWORD }}' }
      - run: base64 -w0 rq.keystore > rq.keystore.b64
      - uses: actions/upload-artifact@v4
        with: { name: keystore-backup, path: rq.keystore.b64, retention-days: 1 }
```

Before triggering, `gh secret set KEYSTORE_PASSWORD` and `gh secret set KEY_ALIAS` with value `rq` (or owner's chosen alias). After the run: owner downloads the 1-day artifact ONCE, decodes it (`base64 -d rq.keystore.b64 > rq.keystore`), backs it up in TWO places (Google Drive + USB stick), then the artifact self-expires. The keystore never lives in the repo. LOSING IT = cannot ever update installed garages' APKs.

Then `.github/workflows/android-release.yml` (repo root):

```yaml
name: Android release
on:
  workflow_dispatch:
jobs:
  apk:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '22', cache: npm }
      - uses: actions/setup-java@v4
        with: { distribution: temurin, java-version: '21' }
      - run: npm ci
      - run: npx vite build
      - run: |
          echo "${{ secrets.KEYSTORE_BASE64 }}" | base64 -d > mobile/android/rq.keystore
          echo "${{ secrets.KEYSTORE_PASSWORD }}" > mobile/android/keystore.properties
      - run: cd mobile/android && ./gradlew assembleRelease
      - uses: actions/upload-artifact@v4
        with: { name: rq-apk, path: mobile/android/app/build/outputs/apk/release/app-release.apk }
```

`keystore.properties` is read by a small block appended to `mobile/android/app/build.gradle`:

```gradle
def ksProps = new Properties()
def ksFile = rootProject.file("keystore.properties")
if (ksFile.exists()) {
    ksProps.load(new FileInputStream(ksFile))
    android.signingConfigs.release.storeFile = rootProject.file(ksProps['storeFile'] ?: 'rq.keystore')
    android.signingConfigs.release.storePassword = ksProps['storePassword']
    android.signingConfigs.release.keyAlias = 'rq'
    android.signingConfigs.release.keyPassword = ksProps['storePassword']
    android.buildTypes.release.signingConfig = android.signingConfigs.release
}
```

(Blend into the existing build.gradle block structure; read the generated file first. Add secrets BEFORE first release run: `gh secret set KEYSTORE_BASE64 < <(base64 -w0 rq.keystore)` done by owner from the backup.)

## Phase A, Step 9 - verify and PR

Sandbox cannot run Gradle (no Java). Verification in-scope: `npx tsc --noEmit`, `npm test -- --run` full suite (expect 1152 passed + the known processTree failure), `npx vite build` succeeds, `grep -n "server.url" mobile/capacitor.config.ts` finds nothing (we bundle, we never wrap), then PR. The FIRST real APK build happens in CI after merge - check `gh run list --workflow=android-release.yml` and download the artifact, then tell the owner to sideload it (install with unknown-sources allowed) on one phone.

## Phase B, Step 1 - WorkManager periodic sync

In `mobile/android/app/build.gradle` dependencies add `androidx.work:work-runtime-ktx:<latest 2.x>` (match what the Capacitor android template already pulls if any). Create `mobile/android/app/src/main/java/com/tarekhamada/rq/SyncWorker.kt` - a CoroutineWorker that calls a JS bridge into the existing sync path (sync_only wake: run the same code the PWA runs when the tab regains focus; no UI). Register it from `MainActivity` `onCreate` with a ~15-minute `PeriodicWorkRequest` (Android minimum is 15). ALSO add a sync-on-app-open so the badge is always fresh when the user looks.

## Phase B, Step 2 - badge plugin

Small Capacitor plugin (Java, in the same package as SyncWorker) exposing `setBadge(n: number)` via `ShortcutManagerCompat`/`NotificationManagerCompat`. Register with `registerPlugin` from `@capacitor/core` in MainActivity + TS side `registerPlugin('RQBadge')`. After each successful sync, call it with the pending count from Phase-B Step 3.

## Phase B, Step 3 - pending measure (investigate FIRST, then build)

Read `src/hooks/useGarageSync/garageFeed.ts` + `src/offline/onlineMoments.ts`. Find the ack signal (likely a server feed cursor / `subscribersSyncedAt`). If the notebook has no unsent-queue: add `pendingOps` to `src/offline/types.ts` + memory + IndexedDB trio (copy the pattern of an existing store). Append on check-in/check-out; clear on ack. The badge shows its length. Never invent a proxy number.

## Phase C, Step 1 - Firebase (owner does this, you write the checklist)

1. Firebase console > new project "RQ".
2. Add Android app, package `com.tarekhamada.rq`.
3. Download `google-services.json` -> owner stores it, then `gh secret set GOOGLE_SERVICES_JSON < google-services.json` (base64 if the workflow needs it decoded at build; adjust android-release.yml: decode into `mobile/android/app/google-services.json` BEFORE gradlew). The Capacitor Gradle template auto-applies the Google Services plugin if the file exists.
4. Project settings > Service accounts > generate private key JSON -> owner gives the JSON to you ONLY as a Wrangler secret: `npx wrangler secret put FCM_SERVICE_ACCOUNT -e production` (paste the full JSON). Never commit it.
5. Owner backs up everything to the same Drive folder as the keystore.

## Phase C, Step 2 - push tokens + Worker send

- D1 migration (new file in the existing migrations folder): `push_tokens(token TEXT PRIMARY KEY, role TEXT, subject TEXT, created_at)`.
- Register endpoint in `server/cloudflareWorker.ts`: POST from the app after login with its FCM token + role/subject (reuse the existing auth check pattern).
- `server/push/pushRoutes.ts` (new): FCM HTTP v1 send using the service account (JWT -> OAuth2 token; keep it dependency-free like the rest of the Worker, or add the smallest lib if the repo already uses one).
- Cron (extend the existing scheduled handler): morning report at Cairo 08:00 - trigger at BOTH 05:00 and 04:00 UTC; in the handler compute Cairo time via `shared/domain/cairoDate` and fire only when it is 08:00. Payload: yesterday total income, new garages, packages expiring soon. ZERO car data. Send to the admin's token.
- Expiry watch: same cron, send to delegate if the garage has one, else admin (owner rule: delegate first, admin if none or unhandled after 24h - the 24h escalation reuses the same cron pass).

## Phase E, Step 1 - renewal requests

- D1 migration: `renewal_requests(id, garage_id, status, created_at, handled_at, UNIQUE(garage_id, status='open'))` - enforce one open request per garage in the write layer, not just SQL.
- Writes in `server/db/writePort/packageWrites.ts`: new request creator + the auto-close hook (existing package renewal write closes the open request in the SAME transaction - never two writes).
- Reads: admin/delegate request list joins garage name + days left.
- UI: `src/components/garage/RenewRequestCard.tsx` (new): button POSTs the request when online; on failure queues it into `pendingOps` (Phase B queue) so WorkManager flushes it; shows the WhatsApp fallback button (`wa.me/<phone>?text=...` with a pre-filled Arabic message). Phone source: read path in `server/db/repos/garages.ts` - if the garage doc does not already carry delegate/admin phone, add it there. NEVER hardcode.
- Badge + push: new open request increments the admin/delegate badge and fires Phase C push.

## Phase F - testing and rollout

- Unit: cron Cairo-time logic, one-open-request constraint, auto-close transaction, pendingOps queue round-trip.
- The APK itself cannot be tested in the sandbox: verify via the CI artifact on one real phone (owner's), then one garage, then all. PWA stays live the whole time - the APK is additive; a failed rollout = garages keep using the PWA (same account, same server data; nothing to migrate).
- Docs: `docs/RELEASES.md` gets an "APK" section (version, date, what changed, which keystore was used).

## Hard rules for the implementing agent

- NO referral features (garage-to-garage or delegate) - dropped by owner twice.
- NO printer, NO car photos, NO daily file backup.
- NO Play Store / app store anything - owner hands APKs out physically.
- NO `server.url` remote loading in capacitor.config.ts - the dist/ is bundled.
- Morning report has zero car data.
- The PWA must keep working identically for web users at every step (all web behavior behind `isNativePlatform` checks or additive code).
