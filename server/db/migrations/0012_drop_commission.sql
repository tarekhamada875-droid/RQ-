-- The per-sale delegate commission is retired (owner decision 2026-12-17):
-- delegates earn no commission on package sales. Their only earning is the
-- per-garage spending bonus paid into delegates.totalRechargedAmount by the
-- reward engine, so the sale/request commission columns are dead weight.
ALTER TABLE package_sales DROP COLUMN commissionEgp;
ALTER TABLE package_requests DROP COLUMN commissionEgp;
