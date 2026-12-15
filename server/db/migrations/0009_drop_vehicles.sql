-- Phase 5 sweep (local-first): the server car system is deleted — the
-- notebook on the garage phone is the only car brain. Car work never
-- touches the server again; the vehicles table is dead weight.
DROP TABLE IF EXISTS vehicles;
