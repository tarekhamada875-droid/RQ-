-- Chip boxes — the local-first money handoff (Phase 2 of the owner-approved
-- plan). A garage's ENTIRE wallet balance is cut into one signed box per
-- device while online; the phone burns chips offline and the box settles
-- back into the wallet when it reconnects. The server's balance is never
-- stale: the money leaves the wallet at cut time, not at spend time.
--
-- Owner rules baked into this schema:
--   - ONE active box per garage, ever (partial UNIQUE index below). A new
--     box can only be cut after the previous one settles.
--   - No expiry column: a box lives until its chips run out (settled).
--   - No rescue: a lost phone's box is the garage's lost cash.

CREATE TABLE chip_boxes (
  id TEXT PRIMARY KEY,
  garageId TEXT NOT NULL,
  deviceId TEXT NOT NULL,
  chipsTotal INTEGER NOT NULL,
  chipsBurned INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  signature TEXT NOT NULL,
  burnListJson TEXT,
  issuedAt INTEGER NOT NULL,
  settledAt INTEGER
);

CREATE INDEX idx_chip_boxes_garage ON chip_boxes(garageId, status);
CREATE INDEX idx_chip_boxes_device ON chip_boxes(deviceId, status);

-- The one-active-box-per-garage rule, enforced by the database itself.
CREATE UNIQUE INDEX idx_chip_boxes_active_garage
  ON chip_boxes(garageId) WHERE status = 'active';
