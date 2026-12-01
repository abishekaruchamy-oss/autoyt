-- Migration 0020: Phase 11E Ingestion Reliability, Privacy/Access Separation, and Per-Reel Rights Hardening
-- 1. Enforces default-deny rights_confirmed = 0 and explicit per-Reel rights_status ('PENDING_RIGHTS_REVIEW', 'RIGHTS_CONFIRMED', 'RIGHTS_REJECTED')
--    across master_reels, upload_jobs, bulk_queue_items, and automation_batch_items.
-- 2. Separates Instagram account privacy (PUBLIC / PRIVATE / UNKNOWN) from provider access status
--    (ACCESSIBLE / LOGIN_GATED / RATE_LIMITED / TRANSIENT_ERROR / APIFY_FALLBACK_ACTIVE / NOT_FOUND / PRIVATE).
-- 3. Adds durable retry timestamps, backoff failure counts, and monitored_profiles <-> instagram_sources linking.
-- 4. Adds D1-backed cross-isolate provider_circuit_breakers state table.

-- A. Rebuild master_reels cleanly to change rights_confirmed DEFAULT 1 -> DEFAULT 0 and add per-Reel review columns
CREATE TABLE master_reels_phase11e (
    id TEXT PRIMARY KEY,
    shortcode TEXT NOT NULL UNIQUE,
    media_id TEXT,
    source_id TEXT REFERENCES instagram_sources(id) ON DELETE CASCADE,
    source_username TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    video_url TEXT,
    thumbnail_url TEXT,
    caption TEXT,
    duration_seconds REAL,
    original_published_at TEXT,
    views_count INTEGER DEFAULT 0,
    likes_count INTEGER DEFAULT 0,
    comments_count INTEGER DEFAULT 0,
    discovery_workflow TEXT NOT NULL CHECK (discovery_workflow IN (
        'NEW_REEL_MONITOR', 'HISTORICAL_BACKFILL', 'MANUAL_SUBMISSION'
    )),
    apify_account_id TEXT REFERENCES apify_accounts(id) ON DELETE SET NULL,
    apify_run_id TEXT,
    apify_dataset_id TEXT,
    acquisition_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (acquisition_status IN (
        'PENDING', 'STREAMING', 'ARCHIVED', 'URL_EXPIRED', 'FAILED', 'SKIPPED'
    )),
    drive_file_id TEXT,
    drive_file_url TEXT,
    drive_folder_id TEXT,
    publishing_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (publishing_status IN (
        'PENDING', 'QUEUED', 'PROCESSING', 'PUBLISHED', 'FAILED', 'BLOCKED'
    )),
    youtube_video_id TEXT,
    youtube_video_url TEXT,
    youtube_privacy_status TEXT DEFAULT 'private',
    rights_confirmed INTEGER NOT NULL DEFAULT 0,
    rights_status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS_REVIEW' CHECK (rights_status IN (
        'PENDING_RIGHTS_REVIEW', 'RIGHTS_CONFIRMED', 'RIGHTS_REJECTED'
    )),
    rights_decided_at TEXT,
    rights_operator_identity TEXT,
    rights_evidence TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    lease_token TEXT,
    lease_expires_at INTEGER,
    last_error TEXT,
    archived_at TEXT,
    published_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    ai_youtube_title TEXT,
    ai_youtube_description TEXT,
    ai_hashtags_json TEXT,
    ai_keywords_json TEXT,
    ai_youtube_category TEXT,
    ai_model TEXT,
    ai_generated_at TEXT,
    ai_generation_status TEXT,
    ai_originality_status TEXT,
    publishing_mode TEXT
);

INSERT INTO master_reels_phase11e (
    id, shortcode, media_id, source_id, source_username, canonical_url,
    video_url, thumbnail_url, caption, duration_seconds, original_published_at,
    views_count, likes_count, comments_count, discovery_workflow,
    apify_account_id, apify_run_id, apify_dataset_id, acquisition_status,
    drive_file_id, drive_file_url, drive_folder_id, publishing_status,
    youtube_video_id, youtube_video_url, youtube_privacy_status,
    rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    retry_count, max_retries, lease_token, lease_expires_at,
    last_error, archived_at, published_at, created_at, updated_at,
    ai_youtube_title, ai_youtube_description, ai_hashtags_json, ai_keywords_json,
    ai_youtube_category, ai_model, ai_generated_at, ai_generation_status,
    ai_originality_status, publishing_mode
)
SELECT
    id, shortcode, media_id, source_id, source_username, canonical_url,
    video_url, thumbnail_url, caption, duration_seconds, original_published_at,
    views_count, likes_count, comments_count, discovery_workflow,
    apify_account_id, apify_run_id, apify_dataset_id, acquisition_status,
    drive_file_id, drive_file_url, drive_folder_id, publishing_status,
    youtube_video_id, youtube_video_url, youtube_privacy_status,
    CASE WHEN publishing_status = 'PUBLISHED' AND rights_confirmed = 1 THEN 1 ELSE 0 END,
    CASE WHEN publishing_status = 'PUBLISHED' AND rights_confirmed = 1 THEN 'RIGHTS_CONFIRMED' ELSE 'PENDING_RIGHTS_REVIEW' END,
    CASE WHEN publishing_status = 'PUBLISHED' AND rights_confirmed = 1 THEN COALESCE(published_at, updated_at) ELSE NULL END,
    CASE WHEN publishing_status = 'PUBLISHED' AND rights_confirmed = 1 THEN 'historical-migration-0020' ELSE NULL END,
    CASE WHEN publishing_status = 'PUBLISHED' AND rights_confirmed = 1 THEN 'Historical pre-0020 published record' ELSE NULL END,
    retry_count, max_retries, lease_token, lease_expires_at,
    last_error, archived_at, published_at, created_at, updated_at,
    ai_youtube_title, ai_youtube_description, ai_hashtags_json, ai_keywords_json,
    ai_youtube_category, ai_model, ai_generated_at, ai_generation_status,
    ai_originality_status, publishing_mode
FROM master_reels;

DROP TABLE master_reels;
ALTER TABLE master_reels_phase11e RENAME TO master_reels;

CREATE INDEX IF NOT EXISTS idx_master_reels_shortcode ON master_reels(shortcode);
CREATE INDEX IF NOT EXISTS idx_master_reels_source ON master_reels(source_id);
CREATE INDEX IF NOT EXISTS idx_master_reels_acq_status ON master_reels(acquisition_status);
CREATE INDEX IF NOT EXISTS idx_master_reels_pub_status ON master_reels(publishing_status);
CREATE INDEX IF NOT EXISTS idx_master_reels_published_at ON master_reels(original_published_at ASC);
CREATE INDEX IF NOT EXISTS idx_master_reels_rights_status ON master_reels(rights_status);

-- B. Per-Reel rights review tracking on upload_jobs, bulk_queue_items, and automation_batch_items
ALTER TABLE upload_jobs ADD COLUMN rights_status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS_REVIEW';
ALTER TABLE upload_jobs ADD COLUMN rights_decided_at TEXT;
ALTER TABLE upload_jobs ADD COLUMN rights_operator_identity TEXT;
ALTER TABLE upload_jobs ADD COLUMN rights_evidence TEXT;

UPDATE upload_jobs
SET
    rights_status = 'RIGHTS_CONFIRMED',
    rights_decided_at = COALESCE(rights_decided_at, updated_at),
    rights_operator_identity = COALESCE(rights_operator_identity, 'historical-migration-0020'),
    rights_evidence = COALESCE(rights_evidence, 'Historical pre-0020 confirmed upload job')
WHERE rights_confirmed = 1;

ALTER TABLE bulk_queue_items ADD COLUMN rights_confirmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE bulk_queue_items ADD COLUMN rights_status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS_REVIEW';
ALTER TABLE bulk_queue_items ADD COLUMN rights_decided_at TEXT;
ALTER TABLE bulk_queue_items ADD COLUMN rights_operator_identity TEXT;
ALTER TABLE bulk_queue_items ADD COLUMN rights_evidence TEXT;

ALTER TABLE automation_batch_items ADD COLUMN rights_confirmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_batch_items ADD COLUMN rights_status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS_REVIEW';
ALTER TABLE automation_batch_items ADD COLUMN rights_decided_at TEXT;
ALTER TABLE automation_batch_items ADD COLUMN rights_operator_identity TEXT;
ALTER TABLE automation_batch_items ADD COLUMN rights_evidence TEXT;

-- C. Separate Account Privacy vs Provider Access Status + Durable Retry Backoff on monitored_profiles & instagram_sources
ALTER TABLE monitored_profiles ADD COLUMN account_privacy TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE monitored_profiles ADD COLUMN provider_access_status TEXT NOT NULL DEFAULT 'ACCESSIBLE';
ALTER TABLE monitored_profiles ADD COLUMN privacy_source TEXT;
ALTER TABLE monitored_profiles ADD COLUMN last_attempted_check_at TEXT;
ALTER TABLE monitored_profiles ADD COLUMN last_successful_check_at TEXT;
ALTER TABLE monitored_profiles ADD COLUMN current_provider TEXT;
ALTER TABLE monitored_profiles ADD COLUMN last_provider_error TEXT;
ALTER TABLE monitored_profiles ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE monitored_profiles ADD COLUMN next_retry_at TEXT;
ALTER TABLE monitored_profiles ADD COLUMN linked_instagram_source_id TEXT;

-- Preserve checked timestamps and classify prior login-wall RESTRICTED state accurately (not private)
UPDATE monitored_profiles
SET
    last_attempted_check_at = COALESCE(last_attempted_check_at, last_checked_at),
    current_provider = COALESCE(current_provider, 'PUBLIC_IG_NATIVE'),
    last_successful_check_at = CASE WHEN status = 'ACTIVE' THEN COALESCE(last_successful_check_at, last_checked_at) ELSE last_successful_check_at END,
    provider_access_status = CASE
        WHEN status = 'ACTIVE' THEN 'ACCESSIBLE'
        WHEN status = 'NOT_FOUND' THEN 'NOT_FOUND'
        WHEN status = 'ERROR' THEN 'TRANSIENT_ERROR'
        WHEN status = 'RESTRICTED' AND (status_reason LIKE '%429%' OR status_reason LIKE '%Rate limit%') THEN 'RATE_LIMITED'
        WHEN status = 'RESTRICTED' THEN 'LOGIN_GATED'
        ELSE 'ACCESSIBLE'
    END,
    last_provider_error = CASE WHEN status IN ('RESTRICTED', 'ERROR', 'NOT_FOUND') THEN status_reason ELSE NULL END;

-- Operator explicitly confirmed @zackdfilms is a PUBLIC Instagram account
UPDATE monitored_profiles
SET
    account_privacy = 'PUBLIC',
    privacy_source = 'OPERATOR_CONFIRMED'
WHERE LOWER(username) = 'zackdfilms';

ALTER TABLE instagram_sources ADD COLUMN monitored_profile_id TEXT;
ALTER TABLE instagram_sources ADD COLUMN account_privacy TEXT NOT NULL DEFAULT 'UNKNOWN';
ALTER TABLE instagram_sources ADD COLUMN provider_access_status TEXT NOT NULL DEFAULT 'ACCESSIBLE';
ALTER TABLE instagram_sources ADD COLUMN privacy_source TEXT;
ALTER TABLE instagram_sources ADD COLUMN last_attempted_at TEXT;
ALTER TABLE instagram_sources ADD COLUMN last_successful_at TEXT;
ALTER TABLE instagram_sources ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0;
ALTER TABLE instagram_sources ADD COLUMN next_retry_at TEXT;

CREATE INDEX IF NOT EXISTS idx_monitored_profiles_next_retry ON monitored_profiles(next_retry_at);
CREATE INDEX IF NOT EXISTS idx_monitored_profiles_linked_source ON monitored_profiles(linked_instagram_source_id);
CREATE INDEX IF NOT EXISTS idx_instagram_sources_monitored_profile ON instagram_sources(monitored_profile_id);

-- D. Durable Cross-Isolate Provider Circuit Breaker State Table
CREATE TABLE IF NOT EXISTS provider_circuit_breakers (
    provider_name TEXT PRIMARY KEY,
    state TEXT NOT NULL DEFAULT 'CLOSED' CHECK (state IN ('CLOSED', 'HALF_OPEN', 'OPEN')),
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    open_until_at TEXT,
    last_failure_type TEXT,
    last_reason TEXT,
    half_open_probe_token TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
