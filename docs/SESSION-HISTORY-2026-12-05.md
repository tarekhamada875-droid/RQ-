# RQ Project — Session History (Owner-Requested Working Log)

> **What this file is:** a complete, owner-requested record of the working session from the receipt v2 redesign through the connected system audit, the critical double-tap bug fix, and the Phase 1/2/3 fix plan — captured at the owner's request ("create an MD file containing everything since I started chatting with you till this plan moment").
>
> **Date of record:** 2026-12-05. **Head at time of writing:** `4f8578a` (PR #986 merge).
>
> **Standing rule in force:** all owner-facing communication is in English. Arabic lives only inside the app UI.

---

## 1. Working Agreement (How This Session Runs)

- The owner is the sole decision-maker on product direction; the assistant acts as engineer + founder-level advisor and is expected to **push back with evidence** rather than agree politely.
- Delivery flow (proven repeatedly this session): fresh branch from updated `main` → focused commit → push → draft PR via HEREDOC files → `gh pr ready` → poll `gh pr checks` → auto-merge completes on green (via the `auto-merge-main.yml` workflow, enabled by the owner's Actions event policy allowing `pull_request_target`). If a branch is BEHIND main, one `gh pr update-branch <n>` refresh is needed.
- One bounded change per PR. The Production Gate CI decides green/red.
- Interactive design decisions (receipt, buttons, headers) are settled with **clickable HTML mockups** (5 options at a time, light mode only for garage views) that the owner tests before anything lands in the app.
- GPU rendering contract governs all animation work (see §5.6).

---

## 2. Chronological Arc (Everything Shipped This Session)

### 2.1 Receipt v2 — "الشرائط الزاحفة" (PR #978, merged)
Giant sun-readable price with the currency (ج.م) to its left, highlighted emerald duration pill, a 75/25 checkout+delete button row with crawling brand stripes, two-step confirm on both buttons, and a whole-receipt "slam seal" animation. Owner picked this from a field of numbered interactive HTML options (pick 13 of the second batch; an earlier pick mixed option 9's layout with option 6's seal, scaled to cover the whole receipt).

### 2.2 Auto-merge completion (PRs #979, #980)
- The owner's dashboard action (Settings → Actions → Policies → allow `pull_request_target`) was confirmed working — the policy flip resolved the `startup_failure` era.
- #979 added `contents: write` to the workflow so it can complete merges.
- #980 proved the chain end-to-end: merged by the github-actions bot with **zero clicks**. Rule discovered: branches BEHIND `main` need one `gh pr update-branch` refresh; green-and-current branches merge themselves.

### 2.3 Business-rule change — "Delete Anytime" (PR #980, merged)
Owner: *"I don't want this logic rule anymore, so I want even at checkout the receipt and the car history gets deleted as if it never existed."*
- The 5-minute delete window was **removed entirely**. Deletion is allowed at ANY age, ONLY by the entrant (`enteredByEntityId` + `enteredByRole`, fail-closed on legacy records).
- Deleting erases the visit doc + receipt completely (and decrements `todayCount` if entered today, `carsInside` if still inside).
- Credit is **NEVER** returned. Refunds are permanently dead: HTTP 410 `REFUNDS_NOT_SUPPORTED`.
- Client-side credit-refund residue removed. `VEHICLE_COST_GRACE_WINDOW_MS` (5 min, checkout = 0 EGP inside) remains a deliberately separate constant.

### 2.4 UX bug — reflex taps (PR #981, merged)
The receipt appeared exactly under the typing finger, so the exit button got accidental taps. Fix: a **700ms tap-guard** — the receipt renders muted and `pointer-events-none` for 700ms, plus a handler-side guard. Implemented via an optional `receiptCoolDownMs` prop on `RegistrationCard` (0 disables it, for tests).

### 2.5 Button-state distinctness (PR #982, merged)
Owner reported the delete and checkout buttons looked identical at every stage. Five interactive HTML variations were provided (owner required clickable mockups — an initial static batch was rejected). Owner picked **variation ٢ (النموّ / "the grow")**:
- Checkout: idle = brand orange; armed = dark ink gradient + grow-pop + orange pulsing halo.
- Delete: idle = dark ink; armed = deep red + red halo.
- The sibling button dims and shrinks while one is armed. Two-step arm with 10s auto-revert.

### 2.6 Button layout — the detached rail (PR #983, merged)
After clarification rounds (owner's first horizontal request was corrected to: **both buttons vertical in a detached rail on the LEFT of the receipt, delete on TOP, checkout underneath** — "الرف المنفصل", pick 2 of 5), the button row moved out of the paper into a `w-20 shrink-0` rail beside it.

### 2.7 Meta-row collision fix (PR #984, merged)
The rail narrowed the paper; the duration pill wrapped and the arrival time overlapped it. Five HTML options with short⇄long duration toggles were provided; owner picked **4 (cash-receipt header)**: a tiny muted header line above the price — "دخول · اليوم · ١٠:٤٠ م" with a dashed underline — and a lone centered emerald duration pill below.

> **English-only rule set here.** The #984 merge report was delivered in Arabic; the owner set the standing rule: *"please do not speak in Arabic again."* All owner-facing communication since is English-only.

### 2.8 Zero-price checkout hidden (PR #985, merged)
Owner: *"The checkout button should not appear since the price is zero, I thought u are intelligent enough to not make this common sense mistake."*
- Inside the 5-minute cost-grace window (`calculateCost` returns 0), the checkout button **is not rendered at all**: `isFreeGraceExit = !vehicle.isSubscriber && diffMs < VEHICLE_COST_GRACE_WINDOW_MS`.
- The delete button stretches to full rail width (`flex-1 min-h-[64px]`) and is the only exit.
- Checkout reappears live once the price goes positive. Subscribers are unaffected (always pay 0, always get checkout).
- New test pins the behavior.

### 2.9 Connected audit with founder role
Owner granted full decision-making authority ("Act as the sole founder... If I am wrong about something, argue your case"). Scope: Admin Panel + Delegate Dashboard + Garage Dashboard as **one connected system**.

**First Decision:** *"Never let the admin's control room derive truth from a paginated UI list — and never let it fail silently."*

**Top 10 findings (all code-verified):**

| # | Severity | Finding |
|---|----------|---------|
| 1 | 🔴 | `pendingGarages` is filtered from the first-50 page of a `__name__`-ordered list → the Requests queue + badge silently miss pending garages once the collection exceeds 50 docs |
| 2 | 🔴 | `AdminRequestsView` / delegate badge swallow fetch errors → false "all clear" on the money queue |
| 3 | 🔴 | Garage name/phone duplicate check is client-side only, against a partial list (the Worker enforces PIN uniqueness but NOT name/phone) |
| 4 | 🟠 | Emerald `#10b981` survives in 4 places (`App.tsx:44-45`, `AdminDashboard.tsx:78`, `admin-custom-theme.css:19`, `adminSystemConfigService.ts:7` seeded default) violating the owner's brand-orange directive |
| 5 | 🟠 | ~800-line dead `CheckOutModal` still wired through App (nothing calls `setShowCheckOutModal(true)`) |
| 6 | 🟠 | `recalculate-cars-inside` endpoint exists with zero UI surface |
| 7 | 🟡 | Admin header still `py-3` + 11×11 icons vs the shrunken garage header (`py-1`, 8×8) |
| 8 | 🟡 | Pending credit requests capped at 50, no `hasMore` |
| 9 | 🟡 | Admin search blind past page 1 |
| 10 | 🟡 | Config propagation leans on a hidden manual sync page |

**Verified-sound (told to the owner explicitly):** money paths are transactional with idempotency keys + per-garage locks + deny-all rules + parity tests; all 13 Firestore composites match production queries; the session/PIN model is sound.

### 2.10 Critical bug — first tap doesn't register (PR #986, merged)
Owner report: *"When I check in, check out, or delete a car receipt, it does not register the first time... I hear the success tone even on the first time when it did NOT register."* Owner flagged it as blocking-everything.

**Root-cause answers to the owner's 3 questions:**
1. **Why the first tap doesn't save:** two proven swallow paths. (a) Taps inside the 3s transaction lock returned `null` from `handleCheckIn` — the same value as success — so `RegistrationCard` cleared the plate (looked like success, nothing sent); (b) the 700ms tap-guard swallows the receipt's first tap, and the next tap only arms.
2. **Why the tone plays before the save:** the delete path played `soundManager.play('checkOut')` at SUBMIT (before the server call) and closed the receipt instantly — a failed delete had already announced success. Check-in/checkout tones were honest (fire only after a confirmed 2xx; `apiClient` throws on every non-OK/malformed response).
3. **Duplicates?** NO — stable per-intent idempotency keys; the Worker dedups (re-check-in → 409 `ALREADY_INSIDE` with the existing vehicle; retry checkout/delete → the committed result).

**Fixes (PR #986):**
- Delete tone + receipt dismissal moved to the **confirmed path only**. In-flight = receipt stays open with a spinner on the delete button; failure = receipt stays open for in-place retry with the same idempotency key.
- Lock-swallowed check-in returns `formatted` (the plate is restored) instead of `null`.
- Dead `VEHICLE_DELETE_WINDOW_EXPIRED` catch branch removed.
- +3 regression tests.
- Transparency note: the first guard insertion landed AFTER `acquireTransactionLock()`, making `isTransactionLocked()` always true — 6 tests caught it; the guard moved before `overlay.setIsLoading(true); acquireTransactionLock();`. All 13 hook tests passed.

### 2.11 The fix plan (delivered; awaiting owner's go)

**Phase 1 — critical:**
1. **Server-authoritative pending queues**: Worker endpoint returning complete pending garages (`status=='pending'` query + new composite index `garages(status, createdAt)`) and pending credit requests with a count / more-than-50 signal; the admin Requests view + badge read it. — 2 PRs, Medium effort.
2. **Fail-loud admin fetches**: explicit error state + retry; "empty" must never mean "broken". — Small.
3. **Server-enforced garage name/phone uniqueness** in the create route. — Small.

**Phase 2 — optimizations:**
4. Complete emerald purge (seeded default + 3 literals → brand orange; update the live config doc).
5. Delete the dead ~800-line `CheckOutModal` + wiring + tests (owner-blessed).
6. Expose `recalculate-cars-inside` in garage details with a confirm dialog.
7. Shrink the admin header to match the garage header.

**Phase 3 — later:**
8. Server-side admin search (prefix on name/phone).
9. Config-sync failure surfacing (visible banner on a failed auto-bump).

**Two verdicts delivered with the plan:**
- **Database/indexing:** all 13 composites verified matching production queries; the ONLY addition needed is `garages(status, createdAt)` for Phase 1; nothing to remove; no schema change worth the risk.
- **Stack/rewrite:** verdict formed — **do NOT rewrite**. TS + React + Hono + Cloudflare Workers is the right stack; the full "optimize for the 80%" case will be presented when that item is discussed.

---

## 3. Business Rules Currently in Force

- **Deletion:** allowed at ANY age, ONLY by the entrant; erases the visit + receipt completely; credit NEVER returned; refunds 410 `REFUNDS_NOT_SUPPORTED`.
- **Cost grace window:** `VEHICLE_COST_GRACE_WINDOW_MS` = 5 min; checkout inside it costs 0 EGP; checkout button hidden entirely during it (non-subscribers).
- **Money model:** credit debited at CHECK-IN; checkout never touches credits; credits don't expire; trial = 50 credits on approval; referral = 10 credits one-time; delegate commission = 100 EGP rolling 30-day on ≥500 EGP grants.
- **Single-truth limits:** `server/domain/limits.ts` is the source of truth, `src/utils/limits.ts` mirrors it, parity tests pin both sides.
- **Payment wall:** renders above the registration card at 0 credit, never blocks checkout, hides while the keypad is open; check-in buttons hidden at 0 credit; priced recharge sentence at the garage's effective price; "محفظة فقط" caption; no wallet icon.
- **Receipt:** 700ms tap-guard; two-step arm (10s auto-revert); success tone + dismissal fire only on Worker confirmation.

## 4. Technical Contracts Worth Remembering

- **Idempotency:** intent-stable keys per fingerprint (`garage:id` for checkout/delete, `garage:plate:type` for check-in) stored in refs, cleared on success, reused on ambiguous retries.
- **Transaction lock:** 3s minimum floor (`useTransactionLock`); `isLoading` includes the lock window; a lock-swallowed check-in returns a formatted plate (non-null return = plate restored).
- **GPU rendering contract** (`src/__tests__/gpuRenderingContract.test.ts`): never animate top/left/right/bottom/width/height/margin/padding/box-shadow; keyframes use translate3d/scale3d + opacity; will-change quota = exactly 5; `prefers-reduced-motion` gate block in `index.css` must contain the listed classes; offline guide stays LAST in index.css.
- **Firestore indexes:** 13 composites in `firestore.indexes.json`, all verified. Phase 1 adds `garages(status ASC, createdAt ASC/DESC)`.
- **Arabic/codepoint gotchas:** JSX strings may be real Arabic chars OR literal `\u` escapes — grep actual bytes before anchoring; `\\u` in python heredocs → literal `\u` in the file; `formatPlateNumber` canonicalizes plates with a colon — never hand-write expected plate formats in tests.

## 5. Open Threads

- **Fix plan Phases 1–3:** awaiting the owner's per-phase go.
- **Two verdict discussions owed in full:** database/indexing case (only addition = `garages(status, createdAt)`), stack case (no rewrite; "optimize for the 80%" list pending).
- **Demo branch:** `demo/receipt-button-states` (3 interactive mockup files) — delete only with the owner's OK.
- **Auto-merge refinement (offered, not built):** teach the workflow to auto-update BEHIND branches.
- **Parked (no build without explicit go):** manual price override at checkout; entry-type frozen after 5 min; F3 Firebase Auth removal; the `rq-aeg` vs `rq-acg` pages.dev mystery.
- **Known baseline:** `server/processTree.test.ts` fails locally only (1168 pass + 1 known fail = green; passes in CI).
