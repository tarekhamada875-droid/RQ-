-- Schema cleanup (PR E, 2026-12-12). Drops the tombstone tables and dead
-- columns left over from the Firebase era. Reversible by design: everything
-- dropped here is write-only or tombstone — runtime behavior does not change.
--
-- The vitest D1 harness applies migrations automatically, so every test run
-- exercises this file. CI applies migrations remotely before every Worker
-- swap (the Production Gate introduced in PR #1065), so no manual prod step
-- is needed.

-- recharge_requests: the recharge-request flow was removed (owner decision
-- 2026-10-29). The table is no longer written by any route; the garage
-- deletion sweep no longer references it.
DROP TABLE IF EXISTS recharge_requests;

-- payment_reference_markers: payment references were removed on 2026-10-29.
-- The table is no longer written by any route; the garage deletion sweep no
-- longer references it.
DROP TABLE IF EXISTS payment_reference_markers;

-- delegate_garage_creation_quota_locks: write-only decoration. The daily
-- quota is enforced by a COUNT(*) on garages filtered by createdByDelegateId
-- and createdAt bounds (garageCreateWrites.ts). This lock table was never
-- read by any production code path.
DROP TABLE IF EXISTS delegate_garage_creation_quota_locks;

-- garages.carsInsideCount: duplicate of garages.carsInside (the live counter
-- updated by SQL arithmetic on every check-in/out). Only ever reset to 0 by
-- the garage-creation seed; no production code reads it.
ALTER TABLE garages DROP COLUMN carsInsideCount;

-- garages.totalGaragesReferredCount: a denormalized counter that was written
-- by the delegate referral flow but never read by any production code path.
ALTER TABLE garages DROP COLUMN totalGaragesReferredCount;

-- admin_settings.pin / pinLookupHash: the admin PIN lives in private_pins
-- (entityType='admin_settings', entityId='auth_pin'). The admin_settings
-- row is kept only as an existence marker for the auth_pin entity; these
-- legacy columns are never read by any production code path.
ALTER TABLE admin_settings DROP COLUMN pin;
ALTER TABLE admin_settings DROP COLUMN pinLookupHash;

-- admin_settings.currentSessionId / activeSessionIdsJson: entity-doc session
-- markers retired by C2 (owner decision 2026-11-29: one PIN may be live on
-- several devices). The device session row in `sessions` is the auth record;
-- these marker columns were written but never read.
ALTER TABLE admin_settings DROP COLUMN currentSessionId;
ALTER TABLE admin_settings DROP COLUMN activeSessionIdsJson;

-- sessions.currentSessionId / activeSessionIdsJson: same retirement as
-- admin_settings. The session row itself is the auth record; these marker
-- columns on the session row were written by INSERTs but never read.
-- sessionTokenExpiresAt is LIVE (PR #1064 fast-PIN login) and is NOT touched.
ALTER TABLE sessions DROP COLUMN currentSessionId;
ALTER TABLE sessions DROP COLUMN activeSessionIdsJson;

-- delegates.currentSessionId / activeSessionIdsJson: same retirement as
-- admin_settings. Entity-doc session markers were written but never read.
ALTER TABLE delegates DROP COLUMN currentSessionId;
ALTER TABLE delegates DROP COLUMN activeSessionIdsJson;
