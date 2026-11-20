-- Migration 0006: Bulk Reel URL Submission and Sequential Processing Queue
-- Adds tables for batch tracking and sequential queue coordination.
-- Preserves 100% of existing tables and rows without table rebuilding.

CREATE TABLE IF NOT EXISTS bulk_batches (
    id TEXT PRIMARY KEY,
    name TEXT,
    total_count INTEGER NOT NULL DEFAULT 0,
    valid_count INTEGER NOT NULL DEFAULT 0,
    invalid_count INTEGER NOT NULL DEFAULT 0,
    pending_count INTEGER NOT NULL DEFAULT 0,
    processing_count INTEGER NOT NULL DEFAULT 0,
    completed_count INTEGER NOT NULL DEFAULT 0,
    failed_count INTEGER NOT NULL DEFAULT 0,
    skipped_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'PAUSED', 'COMPLETED', 'FAILED', 'CANCELLED')),
    is_paused INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bulk_batches_status ON bulk_batches(status);
CREATE INDEX IF NOT EXISTS idx_bulk_batches_created_at ON bulk_batches(created_at DESC);

CREATE TABLE IF NOT EXISTS bulk_queue_items (
    id TEXT PRIMARY KEY,
    batch_id TEXT NOT NULL REFERENCES bulk_batches(id) ON DELETE CASCADE,
    position INTEGER NOT NULL,
    original_url TEXT NOT NULL,
    shortcode TEXT NOT NULL,
    job_id TEXT REFERENCES upload_jobs(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'SKIPPED')),
    lease_token TEXT,
    lease_expires_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    error_details TEXT,
    result_summary TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_batch_pos ON bulk_queue_items(batch_id, position ASC);
CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_status ON bulk_queue_items(status);
CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_shortcode ON bulk_queue_items(shortcode);
CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_job_id ON bulk_queue_items(job_id);

ALTER TABLE upload_jobs ADD COLUMN bulk_batch_id TEXT;
ALTER TABLE upload_jobs ADD COLUMN bulk_item_id TEXT;
