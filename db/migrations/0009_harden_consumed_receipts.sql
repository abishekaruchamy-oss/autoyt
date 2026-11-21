-- Migration 0009: Forward-Only Hardening of ig_backfill_consumed_receipts
-- Rebuilds ig_backfill_consumed_receipts with strict NOT NULL constraints across all security fields.
-- Guarantees that UNIQUE(reel_id, attempt_id) is 100% effective with zero NULL attempt IDs.
-- Safely preserves existing rows and handles legacy rows without data loss.

CREATE TABLE ig_backfill_consumed_receipts_new (
    receipt_id TEXT PRIMARY KEY NOT NULL,
    receipt_type TEXT NOT NULL DEFAULT 'PRODUCTION_VERIFIED' CHECK (receipt_type IN ('PRODUCTION_VERIFIED', 'SIMULATION_TEST')),
    profile_id TEXT NOT NULL REFERENCES ig_backfill_profiles(id) ON DELETE CASCADE,
    reel_id TEXT NOT NULL REFERENCES ig_backfill_reels(id) ON DELETE CASCADE,
    shortcode TEXT NOT NULL,
    attempt_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    youtube_video_id TEXT NOT NULL,
    youtube_video_url TEXT NOT NULL DEFAULT '',
    privacy_status TEXT NOT NULL DEFAULT 'private' CHECK (privacy_status = 'private'),
    attempt_tag TEXT NOT NULL,
    verified_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    signature TEXT NOT NULL,
    consumed_at TEXT NOT NULL DEFAULT (datetime('now')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (reel_id, attempt_id)
);

INSERT INTO ig_backfill_consumed_receipts_new (
    receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
    channel_id, youtube_video_id, youtube_video_url, privacy_status,
    attempt_tag, verified_at, expires_at, signature, consumed_at, created_at
)
SELECT
    receipt_id,
    COALESCE(receipt_type, 'PRODUCTION_VERIFIED'),
    profile_id,
    reel_id,
    COALESCE(shortcode, 'UNKNOWN'),
    COALESCE(attempt_id, 'att_' || receipt_id),
    COALESCE(channel_id, 'UNKNOWN'),
    youtube_video_id,
    COALESCE(youtube_video_url, 'https://youtube.com/shorts/' || youtube_video_id),
    'private',
    COALESCE(attempt_tag, 'legacy-receipt'),
    COALESCE(verified_at, CAST(strftime('%s', 'now') * 1000 AS INTEGER)),
    COALESCE(expires_at, CAST((strftime('%s', 'now') + 86400) * 1000 AS INTEGER)),
    COALESCE(signature, 'legacy-signature'),
    consumed_at,
    created_at
FROM ig_backfill_consumed_receipts;

DROP TABLE ig_backfill_consumed_receipts;
ALTER TABLE ig_backfill_consumed_receipts_new RENAME TO ig_backfill_consumed_receipts;

CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_profile ON ig_backfill_consumed_receipts(profile_id);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_reel ON ig_backfill_consumed_receipts(reel_id);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_video ON ig_backfill_consumed_receipts(youtube_video_id);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_consumed_receipts_expires_at ON ig_backfill_consumed_receipts(expires_at);
