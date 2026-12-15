-- Subscription packages replace the prepaid-credit model entirely
-- (owner decision 2026-12-19): garages buy TIME, not credits.
-- Nothing is carried over — the owner chose a fresh start.

ALTER TABLE garages ADD COLUMN packageEndsAt INTEGER;
ALTER TABLE garages ADD COLUMN packageId TEXT;
ALTER TABLE garages ADD COLUMN packageName TEXT;

DROP TRIGGER IF EXISTS trg_garages_credits_non_negative;
ALTER TABLE garages DROP COLUMN credits;
ALTER TABLE garages DROP COLUMN creditRateOverride;

ALTER TABLE garages DROP COLUMN lastCreditGrantAt;
ALTER TABLE garages DROP COLUMN firstPaidCreditGrantAt;
ALTER TABLE garages DROP COLUMN firstQualifyingGrantAt;
ALTER TABLE garages DROP COLUMN lastCommissionGrantAt;

DROP TABLE IF EXISTS credit_requests;
DROP TABLE IF EXISTS credit_request_locks;
DROP TABLE IF EXISTS credit_ledger;
DROP TABLE IF EXISTS credit_referral_awards;
DROP TABLE IF EXISTS recharge_requests;
DROP TABLE IF EXISTS payment_reference_markers;
DROP TABLE IF EXISTS chip_boxes;

-- The admin-defined package catalog lives with the rest of the system config.
ALTER TABLE system_config ADD COLUMN packagesJson TEXT;

CREATE TABLE IF NOT EXISTS package_sales (
  id TEXT PRIMARY KEY,
  garageId TEXT NOT NULL,
  delegateId TEXT,
  packageId TEXT,
  packageName TEXT,
  days INTEGER NOT NULL,
  priceEgp REAL NOT NULL,
  commissionEgp REAL NOT NULL DEFAULT 0,
  createdAt INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_package_sales_garage ON package_sales(garageId, createdAt);
CREATE INDEX IF NOT EXISTS idx_package_sales_delegate ON package_sales(delegateId, createdAt);

-- Delegate → admin package requests (one shape only: the whole package).
CREATE TABLE IF NOT EXISTS package_requests (
  id TEXT PRIMARY KEY,
  delegateId TEXT NOT NULL,
  delegateName TEXT,
  garageId TEXT NOT NULL,
  garageName TEXT,
  packageId TEXT NOT NULL,
  packageName TEXT,
  days INTEGER NOT NULL,
  priceEgp REAL NOT NULL,
  commissionEgp REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  rejectionReason TEXT,
  createdAt INTEGER NOT NULL,
  reviewedAt INTEGER,
  reviewedBy TEXT
);
CREATE INDEX IF NOT EXISTS idx_package_requests_delegate ON package_requests(delegateId, status);
CREATE INDEX IF NOT EXISTS idx_package_requests_garage ON package_requests(garageId, status);
CREATE INDEX IF NOT EXISTS idx_package_requests_status ON package_requests(status, createdAt);
