-- Migration 0013: Google Drive to YouTube Shorts FIFO Automation
-- Tracks FIFO queue discovered from Google Drive, AI metadata cache, IST daily quota, and upload receipts.
-- Safe, additive, and idempotent schema design.

CREATE TABLE IF NOT EXISTS drive_video_queue (
    id TEXT PRIMARY KEY,
    drive_file_id TEXT NOT NULL UNIQUE,
    drive_filename TEXT NOT NULL,
    drive_created_time TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL DEFAULT 0,
    md5_checksum TEXT,
    position INTEGER NOT NULL,
    queue_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (queue_status IN (
        'PENDING', 'PROCESSING', 'PUBLISHED', 'FAILED', 'SKIPPED'
    )),
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    lease_token TEXT,
    lease_expires_at INTEGER,
    error_details TEXT,
    discovered_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_drive_queue_fifo ON drive_video_queue(queue_status, drive_created_time ASC, drive_file_id ASC);
CREATE INDEX IF NOT EXISTS idx_drive_queue_file_id ON drive_video_queue(drive_file_id);
CREATE INDEX IF NOT EXISTS idx_drive_queue_pos ON drive_video_queue(position ASC);

CREATE TABLE IF NOT EXISTS video_ai_metadata (
    drive_file_id TEXT PRIMARY KEY REFERENCES drive_video_queue(drive_file_id) ON DELETE CASCADE,
    title TEXT NOT NULL,
    caption TEXT NOT NULL,
    description TEXT NOT NULL,
    hashtags_json TEXT NOT NULL,
    tags_json TEXT,
    ai_model TEXT NOT NULL DEFAULT 'gemini-1.5-flash',
    generation_status TEXT NOT NULL DEFAULT 'COMPLETED',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS daily_publishing_quota (
    ist_date TEXT PRIMARY KEY,
    successful_uploads_count INTEGER NOT NULL DEFAULT 0,
    max_limit INTEGER NOT NULL DEFAULT 5,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS drive_upload_records (
    id TEXT PRIMARY KEY,
    drive_file_id TEXT NOT NULL REFERENCES drive_video_queue(drive_file_id),
    youtube_video_id TEXT NOT NULL,
    youtube_video_url TEXT NOT NULL,
    privacy_status TEXT NOT NULL DEFAULT 'private',
    ist_date TEXT NOT NULL,
    slot_time_ist TEXT,
    published_at TEXT NOT NULL DEFAULT (datetime('now')),
    receipt_signature TEXT
);

CREATE INDEX IF NOT EXISTS idx_drive_upload_records_date ON drive_upload_records(ist_date);
CREATE INDEX IF NOT EXISTS idx_drive_upload_records_file_id ON drive_upload_records(drive_file_id);
