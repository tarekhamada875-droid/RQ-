-- RQ D1 initial schema — Phase 2 PR 4 of the Firebase-to-Cloudflare migration.
--
-- MIRRORING RULE (migration plan §3): this schema mirrors the Firestore data
-- model 1:1. Do not redesign it. Every table is keyed by the Firestore doc
-- id (TEXT PRIMARY KEY); subcollections become (parentId, id) composite keys.
--
-- Storage conventions (migration plan §7 traps):
--   * Timestamps: INTEGER epoch milliseconds everywhere. Firestore Date
--     fields convert at the repo layer, never in route code.
--   * Booleans: SQLite has no true booleans — INTEGER 0/1, converted only
--     inside the repo layer.
--   * Money (EGP amounts): REAL (already fractional). Credits/counts: INTEGER.
--   * Nested maps / variable-shaped docs (Firestore allows arbitrary fields):
--     a dedicated JSON TEXT column (`payload_json`, `report_json`, …) holds
--     exactly the fields that have no dedicated column. Repos own the
--     split — dedicated columns are the ones routes FILTER or ORDER by.
--
-- Firestore collections → tables:
--   garages                              → garages
--   garages/{id}/vehicles                → vehicles
--   garages/{id}/subscribers             → subscribers
--   garages/{id}/daily_stats             → daily_stats
--   garages/{id}/events, delegates/{id}/events → events (parent_path column)
--   garages/{id}/maintained_summary      → maintained_summary
--   admin_summary/global                 → admin_summary
--   delegates                            → delegates
--   settlements                          → settlements
--   admin_settings                       → admin_settings
--   admins                               → admins
--   admin_sessions, delegate_sessions, garage_sessions → sessions (role column)
--   session_index                        → session_index
--   activity_logs                        → activity_logs
--   credit_requests                      → credit_requests
--   credit_request_locks                 → credit_request_locks
--   credit_ledger                        → credit_ledger
--   credit_referral_awards               → credit_referral_awards
--   private_pins                         → private_pins
--   pin_reservations                     → pin_reservations
--   retired_pins                         → retired_pins
--   idempotency_records                  → idempotency_records
--   rate_limits (+ per-env variants)     → rate_limits (collection baked into id)
--   delegate_garage_creation_quota_locks → delegate_garage_creation_quota_locks
--   garage_deletion_jobs                 → garage_deletion_jobs
--   payment_reference_markers            → payment_reference_markers
--   recharge_requests                    → recharge_requests
--   system_config                        → system_config

CREATE TABLE garages (
  id TEXT PRIMARY KEY,
  name TEXT,
  nameKey TEXT,
  phone TEXT,
  hourlyRate REAL,
  overnightRate REAL,
  billingModel TEXT,
  status TEXT,
  hasMonthlySubscribers INTEGER,
  isTrial INTEGER,
  dailyCapacity INTEGER,
  credits INTEGER,
  carsInside INTEGER,
  carsInsideCount INTEGER,
  todayCount INTEGER,
  todayRevenue REAL,
  totalRevenue REAL,
  totalAdminRevenue REAL,
  totalVehiclesOut INTEGER,
  totalGaragesReferredCount INTEGER,
  isLocked INTEGER,
  lockReason TEXT,
  isSuspended INTEGER,
  isMaintenanceMode INTEGER,
  maintenanceMessage TEXT,
  assignedDelegateId TEXT,
  checkInSound TEXT,
  checkOutSound TEXT,
  ownerName TEXT,
  shimmerColor TEXT,
  createdByDelegateId TEXT,
  createdByDelegateName TEXT,
  referrerId TEXT,
  referrerName TEXT,
  referredByGarageId TEXT,
  referredByGarageName TEXT,
  creditRateOverride REAL,
  balanceExpiry INTEGER,
  lastTransactionDate TEXT,
  lastRateChangeDate INTEGER,
  lastCreditGrantAt INTEGER,
  firstPaidCreditGrantAt INTEGER,
  firstQualifyingGrantAt INTEGER,
  lastCommissionGrantAt INTEGER,
  deletionStartedAt INTEGER,
  deletionStartedBy TEXT,
  isDeleting INTEGER,
  currentSessionId TEXT,
  activeSessionIdsJson TEXT,
  createdAt INTEGER,
  updatedAt INTEGER,
  extraJson TEXT
);
CREATE INDEX idx_garages_nameKey ON garages(nameKey);
CREATE INDEX idx_garages_phone ON garages(phone);
CREATE INDEX idx_garages_createdByDelegateId ON garages(createdByDelegateId);
CREATE INDEX idx_garages_referrerId ON garages(referrerId);
CREATE INDEX idx_garages_status ON garages(status);

CREATE TABLE vehicles (
  garageId TEXT NOT NULL,
  id TEXT NOT NULL,
  plate TEXT,
  plateNumber TEXT,
  plateNumberRaw TEXT,
  type TEXT,
  status TEXT,
  isSubscriber INTEGER,
  entryTime INTEGER,
  exitTime INTEGER,
  totalCost REAL,
  staffId TEXT,
  staffName TEXT,
  enteredByUid TEXT,
  enteredByEntityId TEXT,
  enteredByRole TEXT,
  operationId TEXT,
  operationVersion INTEGER,
  creditDebitJson TEXT,
  PRIMARY KEY (garageId, id)
);
CREATE INDEX idx_vehicles_garage_status ON vehicles(garageId, status);
CREATE INDEX idx_vehicles_plateNumberRaw ON vehicles(plateNumberRaw);

CREATE TABLE subscribers (
  garageId TEXT NOT NULL,
  id TEXT NOT NULL,
  plateNumber TEXT,
  plateNumberRaw TEXT,
  startDate TEXT,
  endDate TEXT,
  status TEXT,
  createdAt INTEGER,
  updatedAt INTEGER,
  extraJson TEXT,
  PRIMARY KEY (garageId, id)
);
CREATE INDEX idx_subscribers_garage_plate ON subscribers(garageId, plateNumberRaw);

CREATE TABLE daily_stats (
  garageId TEXT NOT NULL,
  dateId TEXT NOT NULL,
  count INTEGER,
  limitValue INTEGER,
  revenue REAL,
  reportAggregateVersion INTEGER,
  reportJson TEXT,
  createdAt INTEGER,
  PRIMARY KEY (garageId, dateId)
);

CREATE TABLE events (
  id TEXT PRIMARY KEY,
  parentPath TEXT,
  eventId TEXT,
  schemaVersion INTEGER,
  garageId TEXT,
  aggregateType TEXT,
  aggregateId TEXT,
  eventType TEXT,
  occurredAt TEXT,
  recordedAt TEXT,
  actorUid TEXT,
  actorRole TEXT,
  idempotencyKey TEXT,
  correlationId TEXT,
  operationId TEXT,
  payloadJson TEXT,
  createdAt INTEGER
);
CREATE INDEX idx_events_parentPath ON events(parentPath);
CREATE INDEX idx_events_garageType ON events(garageId, eventType);
CREATE INDEX idx_events_idempotencyKey ON events(idempotencyKey);

CREATE TABLE maintained_summary (
  garageId TEXT NOT NULL,
  docId TEXT NOT NULL,
  schemaVersion INTEGER,
  garageIdValue TEXT,
  name TEXT,
  balanceExpiry INTEGER,
  isTrial INTEGER,
  dailyCapacity INTEGER,
  hourlyRate REAL,
  dateId TEXT,
  stale INTEGER,
  carsInside INTEGER,
  todayEntries INTEGER,
  todayExits INTEGER,
  todayRevenue REAL,
  updatedAt INTEGER,
  extraJson TEXT,
  PRIMARY KEY (garageId, docId)
);
CREATE INDEX idx_maintained_summary_garage ON maintained_summary(garageId);

CREATE TABLE admin_summary (
  id TEXT PRIMARY KEY,
  schemaVersion INTEGER,
  summaryScope TEXT,
  stale INTEGER,
  totalGarages INTEGER,
  totalRevenue REAL,
  totalAdminRevenue REAL,
  updatedAt INTEGER,
  extraJson TEXT
);

CREATE TABLE delegates (
  id TEXT PRIMARY KEY,
  name TEXT,
  phone TEXT,
  status TEXT,
  totalCommissionEarned REAL,
  totalRechargedAmount REAL,
  lastSettledAt INTEGER,
  currentSessionId TEXT,
  activeSessionIdsJson TEXT,
  createdAt INTEGER,
  updatedAt INTEGER,
  extraJson TEXT
);
CREATE INDEX idx_delegates_phone ON delegates(phone);

CREATE TABLE settlements (
  id TEXT PRIMARY KEY,
  settlementId TEXT,
  delegateId TEXT,
  cutoffTime INTEGER,
  previousCycleTotal REAL,
  settledByUid TEXT,
  settledAt INTEGER,
  idempotencyKey TEXT,
  createdAt INTEGER
);
CREATE INDEX idx_settlements_delegateId ON settlements(delegateId);

CREATE TABLE admin_settings (
  id TEXT PRIMARY KEY,
  isActive INTEGER,
  pin TEXT,
  pinLookupHash TEXT,
  currentSessionId TEXT,
  activeSessionIdsJson TEXT,
  createdAt INTEGER,
  updatedAt INTEGER,
  extraJson TEXT
);

CREATE TABLE admins (
  id TEXT PRIMARY KEY,
  createdAt INTEGER,
  extraJson TEXT
);

CREATE TABLE sessions (
  role TEXT NOT NULL,
  uid TEXT NOT NULL,
  sessionId TEXT NOT NULL,
  entityId TEXT,
  garageId TEXT,
  displayName TEXT,
  isActive INTEGER,
  lastActive INTEGER,
  sessionTokenExpiresAt INTEGER,
  currentSessionId TEXT,
  activeSessionIdsJson TEXT,
  createdAt INTEGER,
  updatedAt INTEGER,
  extraJson TEXT,
  PRIMARY KEY (role, uid, sessionId)
);
CREATE INDEX idx_sessions_uid ON sessions(uid);
CREATE INDEX idx_sessions_lastActive ON sessions(lastActive);
CREATE INDEX idx_sessions_entityId ON sessions(entityId);

CREATE TABLE session_index (
  id TEXT PRIMARY KEY,
  uid TEXT,
  sessionHash TEXT,
  role TEXT,
  entityCollection TEXT,
  entityId TEXT,
  garageId TEXT,
  displayName TEXT,
  isActive INTEGER,
  lastActive INTEGER,
  updatedAt INTEGER,
  extraJson TEXT
);
CREATE INDEX idx_session_index_uid ON session_index(uid);
CREATE INDEX idx_session_index_updatedAt ON session_index(updatedAt);

CREATE TABLE activity_logs (
  id TEXT PRIMARY KEY,
  garageId TEXT,
  actionType TEXT,
  actorUid TEXT,
  actorRole TEXT,
  timestamp INTEGER,
  expireAt INTEGER,
  payloadJson TEXT,
  createdAt INTEGER
);
CREATE INDEX idx_activity_expire ON activity_logs(expireAt);
CREATE INDEX idx_activity_garage ON activity_logs(garageId, timestamp DESC);

CREATE TABLE credit_requests (
  id TEXT PRIMARY KEY,
  garageId TEXT,
  garageName TEXT,
  delegateId TEXT,
  delegateName TEXT,
  amount INTEGER,
  status TEXT,
  createdAt INTEGER,
  reviewedAt INTEGER,
  reviewedBy TEXT
);
CREATE INDEX idx_credit_requests_delegate ON credit_requests(delegateId, status);
CREATE INDEX idx_credit_requests_garage ON credit_requests(garageId, status);

CREATE TABLE credit_request_locks (
  id TEXT PRIMARY KEY,
  requestId TEXT,
  createdAt INTEGER
);

CREATE TABLE credit_ledger (
  id TEXT PRIMARY KEY,
  garageId TEXT,
  garageName TEXT,
  kind TEXT,
  amount INTEGER,
  balanceBefore INTEGER,
  balanceAfter INTEGER,
  actorUid TEXT,
  actorRole TEXT,
  reason TEXT,
  occurredAt TEXT,
  idempotencyKey TEXT,
  source TEXT,
  paymentConfirmed INTEGER,
  paymentAmountEgp REAL,
  referredGarageId TEXT,
  extraJson TEXT,
  createdAt INTEGER
);
CREATE INDEX idx_credit_ledger_garage ON credit_ledger(garageId, createdAt);
CREATE INDEX idx_credit_ledger_idempotencyKey ON credit_ledger(idempotencyKey);

CREATE TABLE credit_referral_awards (
  id TEXT PRIMARY KEY,
  referredGarageId TEXT,
  referrerGarageId TEXT,
  ledgerEntryId TEXT,
  amount INTEGER,
  status TEXT,
  createdAt INTEGER,
  createdBy TEXT
);

CREATE TABLE private_pins (
  id TEXT PRIMARY KEY,
  pin TEXT,
  pinLookupHash TEXT,
  entityType TEXT,
  entityId TEXT,
  updatedAt INTEGER,
  extraJson TEXT
);
CREATE INDEX idx_private_pins_lookup ON private_pins(entityType, pinLookupHash);

CREATE TABLE pin_reservations (
  id TEXT PRIMARY KEY,
  lookupHash TEXT,
  entityType TEXT,
  entityId TEXT,
  updatedAt INTEGER
);
CREATE INDEX idx_pin_reservations_lookup ON pin_reservations(lookupHash);

CREATE TABLE retired_pins (
  id TEXT PRIMARY KEY,
  lookupHash TEXT,
  lastEntityId TEXT,
  lastEntityType TEXT,
  retiredAt INTEGER,
  updatedAt INTEGER
);

CREATE TABLE idempotency_records (
  id TEXT PRIMARY KEY,
  resultJson TEXT,
  endpoint TEXT,
  actorUid TEXT,
  requestFingerprint TEXT,
  createdAt INTEGER,
  expiresAt INTEGER
);
CREATE INDEX idx_idempotency_expiresAt ON idempotency_records(expiresAt);

CREATE TABLE rate_limits (
  id TEXT PRIMARY KEY,
  count INTEGER,
  resetAt INTEGER,
  expiresAt INTEGER
);
CREATE INDEX idx_rate_limits_expiresAt ON rate_limits(expiresAt);

CREATE TABLE delegate_garage_creation_quota_locks (
  id TEXT PRIMARY KEY,
  delegateId TEXT,
  dateKey TEXT,
  createdAt INTEGER
);

CREATE TABLE garage_deletion_jobs (
  id TEXT PRIMARY KEY,
  garageId TEXT,
  garageName TEXT,
  auditLogId TEXT,
  status TEXT,
  phase TEXT,
  executionMode TEXT,
  cleanupCollectionIndex INTEGER,
  processedRecords INTEGER,
  errorCode TEXT,
  startedAt INTEGER,
  startedBy TEXT,
  leaseToken TEXT,
  leaseExpiresAt INTEGER,
  createdAt INTEGER,
  updatedAt INTEGER,
  extraJson TEXT
);
CREATE INDEX idx_deletion_jobs_status ON garage_deletion_jobs(status);

CREATE TABLE payment_reference_markers (
  id TEXT PRIMARY KEY,
  garageId TEXT,
  extraJson TEXT,
  createdAt INTEGER
);
CREATE INDEX idx_payment_markers_garage ON payment_reference_markers(garageId);

CREATE TABLE recharge_requests (
  id TEXT PRIMARY KEY,
  garageId TEXT,
  extraJson TEXT,
  createdAt INTEGER
);
CREATE INDEX idx_recharge_requests_garage ON recharge_requests(garageId);

CREATE TABLE system_config (
  id TEXT PRIMARY KEY,
  adminColor TEXT,
  paymentWalletNumber TEXT,
  referralFeePerRenewal REAL,
  delegateMonthlyCommission REAL,
  isMaintenanceMode INTEGER,
  maintenanceMessage TEXT,
  creditRate REAL,
  createdAt INTEGER,
  updatedAt INTEGER,
  extraJson TEXT
);

-- ---------------------------------------------------------------------------
-- MONEY GUARDS (Phase 2 PR 5)
--
-- D1 has no interactive transactions, so the check in a Firestore
-- read-validate-write credit debit must live IN THE DATABASE: a debit that
-- would push a garage's credits below zero RAISEs ABORT, which fails the
-- statement and — inside a batch — rolls back the whole atomic write set.
-- (A plain `UPDATE ... WHERE credits >= ?` would silently match 0 rows and
-- COMMIT a batch with the debit skipped; that is the trap this trigger
-- closes. Verified against real D1 behavior in the Phase 2 spike.)
-- The message string is part of the repo contract: the repos map it to the
-- INSUFFICIENT_CREDITS error code the routes already return.
-- Note: no CASE expression here on purpose — D1's migration parser has a
-- documented statement-splitting bug with unparenthesized CASE in trigger
-- bodies; a bare WHEN clause avoids it entirely.
-- ---------------------------------------------------------------------------
CREATE TRIGGER trg_garages_credits_non_negative
BEFORE UPDATE OF credits ON garages
WHEN NEW.credits < 0
BEGIN
  SELECT RAISE(ABORT, 'D1_GUARD_INSUFFICIENT_CREDITS');
END;
