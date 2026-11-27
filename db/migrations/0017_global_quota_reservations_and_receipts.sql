-- Migration 0017: Atomic Global Publishing Quota Slot Reservations & Canonical Quota Receipts
-- Provides cross-isolate D1 concurrency protection via UNIQUE constraints on (ist_date, slot_index),
-- active/ambiguous per-Reel reservation uniqueness, and canonical quota receipt deduplication.

CREATE TABLE IF NOT EXISTS global_publishing_slot_reservations (
    reservation_id TEXT PRIMARY KEY,
    ist_date TEXT NOT NULL,
    slot_index INTEGER NOT NULL,
    slot_time TEXT NOT NULL,
    source TEXT NOT NULL,
    reel_key TEXT,
    youtube_video_id TEXT,
    status TEXT NOT NULL DEFAULT 'RESERVED' CHECK (status IN ('RESERVED', 'CONFIRMED', 'AMBIGUOUS')),
    lease_expires_at INTEGER NOT NULL,
    reserved_at_ms INTEGER NOT NULL,
    confirmed_at_ms INTEGER,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_global_res_date_slot
    ON global_publishing_slot_reservations(ist_date, slot_index);

CREATE UNIQUE INDEX IF NOT EXISTS idx_global_res_reel_key
    ON global_publishing_slot_reservations(reel_key) WHERE reel_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_global_res_status_time
    ON global_publishing_slot_reservations(status, ist_date, reserved_at_ms);

CREATE TABLE IF NOT EXISTS global_publishing_quota_receipts (
    canonical_key TEXT PRIMARY KEY,
    root_key TEXT NOT NULL,
    ist_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_global_quota_receipts_root
    ON global_publishing_quota_receipts(root_key);

CREATE INDEX IF NOT EXISTS idx_global_quota_receipts_date
    ON global_publishing_quota_receipts(ist_date);
