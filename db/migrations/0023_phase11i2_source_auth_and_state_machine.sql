-- Migration 0023: Phase 11I.2 Source Authorization Model & Complete Automatic Pipeline State Machine
-- 1. Adds scoped `source_authorizations` table (never wildcard / standing bypasses).
-- 2. Adds `source_authorization_id` audit link on `upload_jobs` and `master_reels`.
-- 3. Expands `upload_jobs.status` CHECK constraint with explicit Phase 11I.2 automatic pipeline & retry states:
--    `RIGHTS_VALIDATED`, `WAITING_FOR_AUTHORIZATION`, `MEDIA_RETRIEVED`, `DRIVE_ARCHIVED`,
--    `METADATA_VALIDATED`, `QUEUED_FOR_UPLOAD`, `UPLOADING`, `YOUTUBE_PROCESSING`,
--    `FAILED_RETRYING`, `PERMANENTLY_FAILED` while retaining all existing/legacy statuses.
-- 4. Adds durable exponential backoff retry & lease columns (`next_retry_at`, `last_error_code`,
--    `last_error_message`, `permanent_failure_reason`, `auto_recovered`, `processing_lease_token`,
--    `processing_lease_expires_at`).
-- 5. Preserves 100% of existing rows, foreign keys (`bulk_queue_items`, `automation_batch_items`),
--    unique indexes, and timestamps without triggering ON DELETE SET NULL.

CREATE TABLE IF NOT EXISTS source_authorizations (
    id TEXT PRIMARY KEY,
    source_handle TEXT NOT NULL,
    source_id TEXT,
    profile_url TEXT NOT NULL,
    authorization_scope TEXT NOT NULL CHECK (authorization_scope IN (
        'CREATOR_CATALOG', 'EXPLICIT_SOURCE_HANDLE', 'LICENSED_CATALOG'
    )),
    authorization_method TEXT NOT NULL CHECK (authorization_method IN (
        'CREATOR_OWNED_CHANNEL', 'WRITTEN_CREATOR_AGREEMENT', 'LICENSE_CONTRACT', 'OPERATOR_ATTESTED_CATALOG_SCOPE'
    )),
    operator_identity TEXT NOT NULL,
    audit_evidence TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVOKED')),
    expires_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    revoked_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_source_auth_handle ON source_authorizations(source_handle, status);
CREATE INDEX IF NOT EXISTS idx_source_auth_source_id ON source_authorizations(source_id, status);

ALTER TABLE master_reels ADD COLUMN source_authorization_id TEXT;

-- Preserve child FK rows referencing upload_jobs cleanly without firing ON DELETE SET NULL
CREATE TABLE bulk_queue_items_phase11i2_tmp AS
SELECT
    id, batch_id, position, original_url, shortcode, job_id, status,
    lease_token, lease_expires_at, attempts, max_attempts,
    rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    error_details, result_summary, started_at, completed_at, created_at, updated_at
FROM bulk_queue_items;

DROP TABLE bulk_queue_items;

CREATE TABLE automation_batch_items_phase11i2_tmp AS
SELECT
    id, batch_id, position, shortcode, original_url, caption, published_at, job_id, status,
    youtube_video_id, drive_file_id,
    rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    error_details, started_at, completed_at, created_at, updated_at
FROM automation_batch_items;

DROP TABLE automation_batch_items;

CREATE TABLE upload_jobs_phase11i2 (
    id TEXT PRIMARY KEY,
    reel_id TEXT NOT NULL,
    profile_id TEXT REFERENCES monitored_profiles(id) ON DELETE SET NULL,
    account_username TEXT NOT NULL,
    caption TEXT,
    thumbnail_url TEXT,
    original_reel_url TEXT NOT NULL,
    shortcode TEXT,
    media_source_type TEXT DEFAULT 'PUBLIC_PROBE',
    rights_confirmed INTEGER NOT NULL DEFAULT 0,
    rights_status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS_REVIEW',
    rights_decided_at TEXT,
    rights_operator_identity TEXT,
    rights_evidence TEXT,
    source_authorization_id TEXT,
    drive_file_id TEXT,
    drive_file_url TEXT,
    youtube_video_id TEXT,
    youtube_video_url TEXT,
    encrypted_youtube_upload_session_uri TEXT,
    resolved_provider TEXT,
    media_duration_seconds REAL,
    media_size_bytes INTEGER,
    youtube_privacy_status TEXT,
    stage_retries_json TEXT,
    youtube_title TEXT,
    youtube_description TEXT,
    youtube_tags_json TEXT,
    original_caption TEXT,
    ai_youtube_title TEXT,
    ai_youtube_description TEXT,
    ai_hashtags_json TEXT,
    ai_keywords_json TEXT,
    ai_youtube_category TEXT,
    ai_youtube_category_id TEXT,
    ai_model TEXT,
    ai_generated_at TEXT,
    ai_generation_status TEXT,
    ai_originality_status TEXT,
    ai_originality_reason TEXT,
    ai_similarity_score REAL,
    publishing_mode TEXT,
    bulk_batch_id TEXT,
    bulk_item_id TEXT,
    status TEXT NOT NULL DEFAULT 'RECEIVED' CHECK (status IN (
        -- Phase 11I.2 Explicit End-to-End State Machine
        'SUBMITTED', 'RIGHTS_VALIDATED', 'WAITING_FOR_AUTHORIZATION',
        'MEDIA_RETRIEVED', 'DRIVE_ARCHIVED', 'METADATA_VALIDATED',
        'QUEUED_FOR_UPLOAD', 'UPLOADING', 'YOUTUBE_PROCESSING', 'COMPLETED',
        'FAILED_RETRYING', 'PERMANENTLY_FAILED',
        -- Phase 11.0 / 11E Durable Pipeline Stages
        'RECEIVED', 'VALIDATING_URL', 'CHECKING_RIGHTS_POLICY', 'RESOLVING_CREATOR',
        'RESOLVING_MEDIA', 'VALIDATING_MEDIA', 'MEDIA_AVAILABLE',
        'ARCHIVING_TO_DRIVE', 'VERIFYING_DRIVE_ARCHIVE', 'STORED_IN_DRIVE',
        'PREPARING_YOUTUBE_METADATA', 'UPLOADING_TO_YOUTUBE',
        'VERIFYING_YOUTUBE_PUBLICATION', 'FAILED',
        'AMBIGUOUS_UPLOAD', 'WAITING_FOR_AUTHORIZED_MEDIA',
        -- Legacy status aliases retained for full compatibility
        'VALIDATING', 'VERIFYING_UPLOAD', 'DETECTED', 'DOWNLOADING', 'STORED_DRIVE', 'RETRYING'
    )),
    error_details TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    next_retry_at TEXT,
    last_error_code TEXT,
    last_error_message TEXT,
    permanent_failure_reason TEXT,
    auto_recovered INTEGER NOT NULL DEFAULT 0,
    processing_lease_token TEXT,
    processing_lease_expires_at INTEGER,
    detected_at TEXT NOT NULL,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO upload_jobs_phase11i2 (
    id, reel_id, profile_id, account_username, caption, thumbnail_url, original_reel_url, shortcode,
    media_source_type, rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    source_authorization_id,
    drive_file_id, drive_file_url, youtube_video_id, youtube_video_url, encrypted_youtube_upload_session_uri,
    resolved_provider, media_duration_seconds, media_size_bytes, youtube_privacy_status, stage_retries_json,
    youtube_title, youtube_description, youtube_tags_json, original_caption,
    ai_youtube_title, ai_youtube_description, ai_hashtags_json, ai_keywords_json,
    ai_youtube_category, ai_youtube_category_id, ai_model, ai_generated_at,
    ai_generation_status, ai_originality_status, ai_originality_reason, ai_similarity_score,
    publishing_mode, bulk_batch_id, bulk_item_id, status, error_details,
    retry_count, max_retries,
    next_retry_at, last_error_code, last_error_message, permanent_failure_reason, auto_recovered,
    processing_lease_token, processing_lease_expires_at,
    detected_at, completed_at, created_at, updated_at
)
SELECT
    id, reel_id, profile_id, account_username, caption, thumbnail_url, original_reel_url, shortcode,
    media_source_type, rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    NULL,
    drive_file_id, drive_file_url, youtube_video_id, youtube_video_url, encrypted_youtube_upload_session_uri,
    resolved_provider, media_duration_seconds, media_size_bytes, youtube_privacy_status, stage_retries_json,
    youtube_title, youtube_description, youtube_tags_json, original_caption,
    ai_youtube_title, ai_youtube_description, ai_hashtags_json, ai_keywords_json,
    ai_youtube_category, ai_youtube_category_id, ai_model, ai_generated_at,
    ai_generation_status, ai_originality_status, ai_originality_reason, ai_similarity_score,
    publishing_mode, bulk_batch_id, bulk_item_id, status, error_details,
    retry_count, max_retries,
    NULL, NULL, NULL, NULL, 0,
    NULL, NULL,
    detected_at, completed_at, created_at, updated_at
FROM upload_jobs;

DROP TABLE upload_jobs;
ALTER TABLE upload_jobs_phase11i2 RENAME TO upload_jobs;

CREATE INDEX IF NOT EXISTS idx_upload_jobs_status ON upload_jobs(status);
CREATE INDEX IF NOT EXISTS idx_upload_jobs_profile ON upload_jobs(profile_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_upload_jobs_unique_shortcode ON upload_jobs(shortcode) WHERE shortcode IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_upload_jobs_unique_reel_id ON upload_jobs(reel_id);
CREATE INDEX IF NOT EXISTS idx_upload_jobs_next_retry ON upload_jobs(status, next_retry_at);

-- Recreate bulk_queue_items with exact original constraints and FK to rebuilt upload_jobs
CREATE TABLE bulk_queue_items (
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
    rights_confirmed INTEGER NOT NULL DEFAULT 0,
    rights_status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS_REVIEW',
    rights_decided_at TEXT,
    rights_operator_identity TEXT,
    rights_evidence TEXT,
    error_details TEXT,
    result_summary TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO bulk_queue_items (
    id, batch_id, position, original_url, shortcode, job_id, status,
    lease_token, lease_expires_at, attempts, max_attempts,
    rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    error_details, result_summary, started_at, completed_at, created_at, updated_at
)
SELECT
    id, batch_id, position, original_url, shortcode, job_id, status,
    lease_token, lease_expires_at, attempts, max_attempts,
    rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    error_details, result_summary, started_at, completed_at, created_at, updated_at
FROM bulk_queue_items_phase11i2_tmp;

DROP TABLE bulk_queue_items_phase11i2_tmp;

CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_batch_pos ON bulk_queue_items(batch_id, position ASC);
CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_status ON bulk_queue_items(status);
CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_shortcode ON bulk_queue_items(shortcode);
CREATE INDEX IF NOT EXISTS idx_bulk_queue_items_job_id ON bulk_queue_items(job_id);

-- Recreate automation_batch_items with exact original constraints and FK to rebuilt upload_jobs
CREATE TABLE automation_batch_items (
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
    rights_confirmed INTEGER NOT NULL DEFAULT 0,
    rights_status TEXT NOT NULL DEFAULT 'PENDING_RIGHTS_REVIEW',
    rights_decided_at TEXT,
    rights_operator_identity TEXT,
    rights_evidence TEXT,
    error_details TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(batch_id, shortcode)
);

INSERT INTO automation_batch_items (
    id, batch_id, position, shortcode, original_url, caption, published_at, job_id, status,
    youtube_video_id, drive_file_id,
    rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    error_details, started_at, completed_at, created_at, updated_at
)
SELECT
    id, batch_id, position, shortcode, original_url, caption, published_at, job_id, status,
    youtube_video_id, drive_file_id,
    rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence,
    error_details, started_at, completed_at, created_at, updated_at
FROM automation_batch_items_phase11i2_tmp;

DROP TABLE automation_batch_items_phase11i2_tmp;

CREATE INDEX IF NOT EXISTS idx_automation_batch_items_batch_pos ON automation_batch_items(batch_id, position ASC);
CREATE INDEX IF NOT EXISTS idx_automation_batch_items_status ON automation_batch_items(status);
