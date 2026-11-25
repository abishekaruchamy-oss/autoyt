-- Migration 0015: Configurable Publishing Schedule Settings & Global Upload Registry
-- Provides customizable daily publishing targets, dynamic slot configuration, timezone support,
-- and a persistent, globally enforced upload registry with database-level uniqueness constraints.

-- 1. Configurable Publishing Schedule Settings
CREATE TABLE IF NOT EXISTS publishing_schedule_settings (
    id TEXT PRIMARY KEY DEFAULT 'default',
    is_enabled INTEGER NOT NULL DEFAULT 0,
    daily_target INTEGER NOT NULL DEFAULT 2,
    timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
    slots_json TEXT NOT NULL DEFAULT '["12:00","18:30"]',
    min_interval_hours REAL NOT NULL DEFAULT 6.0,
    weekly_target INTEGER NOT NULL DEFAULT 14,
    apply_to_historical INTEGER NOT NULL DEFAULT 1,
    apply_to_new INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Seed default publishing settings matching master directive:
-- 2 Shorts/day, slots: 12:00 PM IST and 6:30 PM IST (06:30 and 13:00 UTC),
-- timezone: Asia/Kolkata, min interval: 6.0h, weekly target: 14, paused: is_enabled = 0
INSERT OR IGNORE INTO publishing_schedule_settings (
    id, is_enabled, daily_target, timezone, slots_json, min_interval_hours, weekly_target, apply_to_historical, apply_to_new
) VALUES (
    'default', 0, 2, 'Asia/Kolkata', '["12:00","18:30"]', 6.0, 14, 1, 1
);

-- 2. Master Persistent Upload Registry
CREATE TABLE IF NOT EXISTS upload_registry (
    id TEXT PRIMARY KEY,
    shortcode TEXT NOT NULL UNIQUE,
    instagram_media_id TEXT,
    reel_id TEXT NOT NULL UNIQUE,
    content_fingerprint TEXT,
    drive_file_id TEXT,
    youtube_video_id TEXT,
    youtube_video_url TEXT,
    acquisition_source TEXT NOT NULL,
    publishing_status TEXT NOT NULL CHECK (publishing_status IN (
        'PENDING', 'PROCESSING', 'PUBLISHED', 'FAILED', 'RECONCILIATION_REQUIRED', 'DUPLICATE_ALREADY_PUBLISHED', 'EXISTING_JOB_IN_PROGRESS', 'BLOCKED'
    )),
    target_youtube_channel TEXT,
    job_id TEXT,
    upload_timestamp TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_upload_reg_shortcode ON upload_registry(shortcode);
CREATE UNIQUE INDEX IF NOT EXISTS idx_upload_reg_reel_id ON upload_registry(reel_id);
CREATE INDEX IF NOT EXISTS idx_upload_reg_yt_id ON upload_registry(youtube_video_id);
CREATE INDEX IF NOT EXISTS idx_upload_reg_channel ON upload_registry(target_youtube_channel, publishing_status);
CREATE INDEX IF NOT EXISTS idx_upload_reg_source ON upload_registry(acquisition_source);
