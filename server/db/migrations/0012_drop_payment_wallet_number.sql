-- Drop the dead paymentWalletNumber column (chat 2026-12-16).
--
-- The field was the wallet number garage owners transferred money to in
-- order to buy credits. The credit model was retired in migration 0010
-- (subscription packages replaced it; packages are sold offline for cash
-- by admin/delegates — no payment gateway, no wallet transfers). The
-- column has had no code writer or reader since: the only place its value
-- ever surfaced was the manual "sync now" button's success message, and
-- that button + its view + its route were removed in the same change.
--
-- SQLite supports ALTER TABLE DROP COLUMN since 3.35.0; D1 ships a newer
-- version, so a plain DROP is safe (migration 0010 already used
-- `ALTER TABLE garages DROP COLUMN credits` with the same approach).

ALTER TABLE system_config DROP COLUMN paymentWalletNumber;
