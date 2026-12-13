-- 0006_events_createdAt_index
-- The admin events-retention/export readers order the events money-note
-- ledger by (createdAt, id). The table previously had no index on createdAt,
-- so every retention summary or export page would scan the whole ledger.
CREATE INDEX IF NOT EXISTS idx_events_createdAt ON events(createdAt);
