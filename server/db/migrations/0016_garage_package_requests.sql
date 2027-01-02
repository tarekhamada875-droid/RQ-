-- Direct garage renewal requests (owner decision 2027-01): the garage owner
-- submits a payment request straight to the admin — no delegate middleman.
-- The request alone never proves payment; the admin verifies the actual
-- transfer before approving, and approval activates the package through the
-- existing atomic activation door.
--
-- This replaces the delegate package_requests flow. The old delegate table
-- and its historical rows are intentionally left untouched (no destructive
-- migration) — new code reads and writes only this table.

CREATE TABLE IF NOT EXISTS garage_package_requests (
  id TEXT PRIMARY KEY,
  garageId TEXT NOT NULL,
  garageName TEXT,
  packageId TEXT NOT NULL,
  packageName TEXT,
  days INTEGER NOT NULL,
  priceEgp REAL NOT NULL,
  senderPhone TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  rejectionReason TEXT,
  createdAt INTEGER NOT NULL,
  reviewedAt INTEGER,
  reviewedBy TEXT
);
CREATE INDEX IF NOT EXISTS idx_garage_payment_requests_status ON garage_package_requests(status, createdAt);
CREATE INDEX IF NOT EXISTS idx_garage_payment_requests_garage ON garage_package_requests(garageId, status);
