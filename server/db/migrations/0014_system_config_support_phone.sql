-- Admin contact phone for garage owners' renewal instructions (owner request 2026-12-21).
-- Lives next to paymentWalletNumber in system_config and is served to clients
-- through the system-config cache like the other active fields.
ALTER TABLE system_config ADD COLUMN supportPhone TEXT;
