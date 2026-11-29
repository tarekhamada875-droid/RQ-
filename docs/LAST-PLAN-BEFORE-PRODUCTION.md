# RQ — Production Plan (COMPLETED)

**Status:** COMPLETED. All blockers resolved. The app is live in production.

**Original purpose:** Turn the owner's questionnaire answers into one clear implementation plan. All items below have been implemented, verified, and deployed.

## Completed decisions (formerly "blockers")

| ID | Decision | Status |
|---|---|---|
| B1 | Pricing: 1 credit per regular car check-in. Subscriber check-in is refused (subscriber cars are not recorded; correction 2026-11-27, owner decision 1B — the original "free entry" text described a retired behavior). Subscriber renewal debits 1 credit (launch-time value was 2; owner changed it to 1, PR #725). No per-garage monthly fee. | ✅ Implemented |
| B2 | Two separate revenues: **Garage Revenue** (money collected from drivers: hourly/overnight rates at check-out, plus the subscriber-renewal debit amount recorded as renewal income) and **Admin Revenue** (EGP collected from garages for credits: 1 EGP = 1 credit, configurable via admin creditRate setting). Tracked separately on garage docs. | ✅ Implemented |
| B3 | Role access: current server permissions are the approved matrix. Workers enforce authorization; UI hiding is not security. | ✅ Implemented |
| B4 | Deletion: garage deletion keeps the deletion audit log (security requirement). Staff deletion removes sessions, Auth user, and activity history. | ✅ Implemented |
| B5 | Test data: synthetic emulator fixtures only. Production data never copied to tests/Preview. | ✅ Enforced by existing security rules |
| B6 | Secrets: never in Git or logs. Logs stay redacted in all environments. | ✅ Enforced |
| B7 | Operations: owner is the sole contact. No SLA or uptime promise. | ✅ Documented |
| B8 | Plate correction: 3 corrections per garage per Cairo day (implemented as the daily deletion limit). | ✅ Implemented |
| B9 | Exhausted-credit screen: shows "رصيدك خلص" with the admin-configured wallet number (set in Admin → Settings → Payment Wallet Number). | ✅ Implemented |
| B10 | No pilot: launch directly when ready. Launched. | ✅ Done |

## Key product rules (confirmed)

- 5-digit PINs for all roles.
- Admin credit grants: 50–2,000 EGP per operation.
- Delegate commission: 100 EGP per qualifying grant (≥ 500 EGP), at most once per 30-day rolling window per garage (launch plan said once per garage; owner later made it recurring).
- Referral award: 10 credits to the referring garage on the referred garage's first qualifying grant (launch-time value was 20; owner changed it to 10, PR #666).
- Sessions: maximum 24 hours.
- Time hidden from user-facing screens.
- Arabic-only UI, RTL layout.

## Features removed (retired)

Announcements, packages/credit-bundle templates, garage-level subscription billing, recharge requests, wallet/top-up workflows, two-day trial, legacy commission paths. Server endpoints no longer exist.

## Production state

The app is live at https://rq-acg.pages.dev with the Worker at https://rq.tarekhamada875.workers.dev. Health check: `/api/health`. Version: `/api/version`.

For current product rules, see `docs/PROJECT.md`. For security invariants, see `docs/SECURITY.md`.

## Firestore index audit (2026-11-29, Part 3 of the cleanup plan)

Every query shape in `server/` and the direct-from-client Firestore reads
(`adminActivityService`, `vehicleService`, `GarageDailyReportModal`,
`adminCoreService`, `adminSubscriberService`) was traced against
`firestore.indexes.json`. Full per-query table lives in the PR that carried
this change. Outcome:

- **Added** `vehicles: status(ASC), entryTime(DES)`. Required by
  `GET /api/vehicles/inside` since the bounded-reads fix (2026-11-21) added
  `orderBy entryTime desc`; the composite was never declared. The garage
  dashboard stopped calling the endpoint on 2026-11-24 (fan-out shrank to
  `dashboard-summary`), which hid the gap; `tools/ten-garage-load-test.mjs`
  still calls it, so the 10-garage load gate would have failed. The
  rules-emulator test now pins this composite so it cannot silently vanish.
- **Reviewed and kept** `staff: garageId(ASC), createdAt(DES)`. No production
  query orders staff by `createdAt` anymore (staff routes/screens were
  retired; remaining staff queries are equality-only). It stays because the
  rules-emulator guard deliberately pins it and a retired collection makes
  its write cost near zero; removal can be revisited with owner approval.
- Everything else verified covered on current main: all declared composites
  have live consumers (activity_logs garageId/actionType/timestamp is
  consumed by adminActivityService + vehicleService; credit_ledger,
  credit_requests, garages, private_pins, pin_reservations all traced);
  single-field lookups (subscriber plates, `session_index`, `daily_stats`,
  per-day `events` ranges) run on automatic indexes; the two-equality pin
  lookups merge automatic indexes.
- Deployment note: no CI workflow deploys `firestore.indexes.json`; apply
  with `firebase deploy --only firestore:indexes`. Definitions removed from
  the file are not deleted from the project without `--force`.
