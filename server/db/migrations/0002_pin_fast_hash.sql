-- Fast-PIN login fingerprint (owner-approved B1, 2026-12-10).
--
-- Adds a secret-keyed HMAC fingerprint column alongside the scrypt hash on
-- private_pins. Login queries this column first (indexed, microseconds of
-- CPU) and only falls back to the scrypt lookup path for legacy rows that do
-- not carry a fingerprint yet. Legacy rows are backfilled opportunistically
-- on their first successful login (upgrade-on-login), never by batch rewrite.
--
-- Nullable on purpose: existing rows stay valid untouched, and
-- ALTER TABLE ... ADD COLUMN with no default never rewrites existing rows.
ALTER TABLE private_pins ADD COLUMN pinFastHash TEXT;
CREATE INDEX idx_private_pins_fast ON private_pins(pinFastHash);
