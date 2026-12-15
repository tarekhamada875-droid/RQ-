-- Roots cleanup: drop dead tables left by deleted features.
--
-- garage_requests (migration 0005): created for the invite-a-garage-owner
-- feature (PR K). The invite feature was deleted entirely (commit 0d5adda,
-- owner decision). The table has zero production code references.
--
-- chip_boxes (migration 0008): created for the chip-box money handoff
-- (local-first Phase 2). The subscription-package model (migration 0010)
-- replaced credits entirely — garages buy TIME, not credits — so chip
-- boxes have no purpose. The table has zero production code references.
DROP TABLE IF EXISTS garage_requests;
DROP TABLE IF EXISTS chip_boxes;
