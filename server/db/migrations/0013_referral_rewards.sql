-- Referral rewards (owner decision 2026-12-17):
--   * A garage nominated by another garage pays its referrer 1 free day per
--     10 paid days purchased after the nomination was set.
--   * A garage created by a delegate pays that delegate 50 EGP for every
--     400 EGP it spends (the delegate's only earning).
-- The counters live on the referred/created garage: referralRewardDaysGranted
-- tracks reward days already paid to its referrer, delegateBonusCount tracks
-- 50-EGP bonuses already paid for its spend, referredAt is when the current
-- nomination was set (purchases before it never count).
ALTER TABLE garages ADD COLUMN referredAt INTEGER;
ALTER TABLE garages ADD COLUMN referralRewardDaysGranted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE garages ADD COLUMN delegateBonusCount INTEGER NOT NULL DEFAULT 0;
