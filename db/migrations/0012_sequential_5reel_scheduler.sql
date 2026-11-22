-- Migration 0012: Sequential 5-Reel Automation Scheduler
-- Manages durable batch orchestration, newest-first ordering, and 180s pacing interval.

CREATE TABLE IF NOT EXISTS automation_batches (
    batch_id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL,
    account_username TEXT NOT NULL,
    target_count INTEGER NOT NULL DEFAULT 5,
    completed_count INTEGER NOT NULL DEFAULT 0,
    current_reel_shortcode TEXT,
    batch_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (batch_status IN (
        'PENDING', 'RUNNING', 'WAITING_INTERVAL', 'COMPLETED', 'FAILED', 'PAUSED'
    )),
    next_execution_at TEXT,
    last_error TEXT,
    execution_lock_token TEXT,
    execution_lock_expires_at INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_automation_batches_status ON automation_batches(batch_status);
CREATE INDEX IF NOT EXISTS idx_automation_batches_next ON automation_batches(next_execution_at);

CREATE TABLE IF NOT EXISTS automation_batch_items (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES automation_batches(batch_id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    shortcode TEXT NOT NULL,
    original_url TEXT NOT NULL,
    caption TEXT,
    published_at TEXT,
    job_id TEXT REFERENCES upload_jobs(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN (
        'PENDING', 'RUNNING', 'COMPLETED', 'FAILED', 'SKIPPED'
    )),
    youtube_video_id TEXT,
    drive_file_id TEXT,
    error_details TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(batch_id, shortcode)
);

CREATE INDEX IF NOT EXISTS idx_automation_batch_items_batch_pos ON automation_batch_items(batch_id, position ASC);
CREATE INDEX IF NOT EXISTS idx_automation_batch_items_status ON automation_batch_items(status);
