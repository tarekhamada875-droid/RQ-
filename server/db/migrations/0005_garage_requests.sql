-- garage_requests table (PR K, invite-a-garage-owner feature, 2026-12-12).
-- Stores public invite requests until admin approval. The request is NOT a
-- garage row — it cannot log in, receive credits, or appear in any operational
-- view until the admin approves it. At approval, the request is converted to
-- a real garage via the existing createGarageDoor.
--
-- Storage choice: option (b) — a new table, NOT a pending garage row.
-- Pending garages CAN log in (pinAuth has no status check), so creating a
-- garage row at submit time would bypass the admin approval gate. A separate
-- table has zero risk to existing views.
--
-- The PIN hashes (pinHash, pinLookupHash, pinFastHash) are computed at submit
-- time using the SAME functions as saveEntityPinD1 (hashPinWithUniqueSalt,
-- computeLookupHash, computePinFastHash). The readable PIN is NEVER stored —
-- it appears exactly once in the submit response. At approval time, the
-- stored hashes are written to private_pins/pin_reservations (binding).
CREATE TABLE garage_requests (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  hourlyRate INTEGER NOT NULL DEFAULT 0,
  overnightRate INTEGER NOT NULL DEFAULT 0,
  referredByGarageId TEXT,
  referredByGarageName TEXT,
  pinHash TEXT NOT NULL,
  pinLookupHash TEXT NOT NULL,
  pinFastHash TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  createdAt INTEGER NOT NULL,
  updatedAt INTEGER NOT NULL
);
CREATE INDEX idx_garage_requests_phone ON garage_requests(phone);
CREATE INDEX idx_garage_requests_status ON garage_requests(status);
