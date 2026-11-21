-- Migration 0008: Persistent Upload Receipt Replay Defense & Atomic Consumption
-- Replaces runtime-only table generation with persistent, database-enforced schema.
-- Guarantees single-use receipt consumption across all Cloudflare Worker isolates and survives restarts.

CREATE TABLE IF NOT EXISTS ig_backfill_consumed_receipts (
    receipt_id TEXT PRIMARY KEY,
    receipt_type TEXT NOT NULL DEFAULT 'PRODUCTION_VERIFIED' CHECK (receipt_type IN ('PRODUCTION_VERIFIED', 'SIMULATION_TEST')),
    profile_id TEXT NOT NULL REFERENCES ig_backfill_profiles(id) ON DELETE CASCADE,
    reel_id TEXT NOT NULL REFERENCES ig_backfill_reels(id) ON DELETE CASCADE,
    shortcode TEXT,
    attempt_id TEXT,
    channel_id TEXT,
    youtube_video_id TEXT NOT NULL,
    youtube_video_url TEXT,
    privacy_status TEXT DEFAULT 'private' CHECK (privacy_status = 'private'),
    attempt_tag TEXT,
    verified_at INTEGER,
    expires_at INTEGER,
    signature TEXT,
    consumed_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (reel_id, attempt_id)
);

CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_profile ON ig_backfill_consumed_receipts(profile_id);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_reel ON ig_backfill_consumed_receipts(reel_id);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_video ON ig_backfill_consumed_receipts(youtube_video_id);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_expires_at ON ig_backfill_consumed_receipts(expires_at);
