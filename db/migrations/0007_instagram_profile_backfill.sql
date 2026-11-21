-- Migration 0007: Persistent Instagram Profile-to-YouTube Shorts Backfill Engine
-- Isolated schema for historical backfill, checkpoints, daily quotas, and non-Meta provider health.
-- Preserves 100% of existing production tables and records without table modifications.

-- 1. Profiles submitted for historical backfill
CREATE TABLE IF NOT EXISTS ig_backfill_profiles (
    id TEXT PRIMARY KEY,
    profile_url TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL,
    display_name TEXT,
    avatar_url TEXT,
    authorization_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (authorization_status IN ('AUTHORIZED', 'PENDING', 'BLOCKED')),
    authorization_text TEXT,
    authorized_by TEXT,
    authorized_at TEXT,
    discovery_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (discovery_status IN ('PENDING', 'IN_PROGRESS', 'DISCOVERED', 'LOGIN_GATED', 'RATE_LIMITED', 'FAILED')),
    discovery_provider TEXT,
    is_active INTEGER NOT NULL DEFAULT 1,
    is_paused INTEGER NOT NULL DEFAULT 0,
    total_reels_discovered INTEGER NOT NULL DEFAULT 0,
    last_discovered_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ig_backfill_profiles_username ON ig_backfill_profiles(username);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_profiles_status ON ig_backfill_profiles(discovery_status);

-- 2. Discovered Reels inventory with historical ordering & state
CREATE TABLE IF NOT EXISTS ig_backfill_reels (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES ig_backfill_profiles(id) ON DELETE CASCADE,
    shortcode TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    caption TEXT,
    published_at INTEGER NOT NULL,
    published_at_iso TEXT,
    thumbnail_url TEXT,
    duration_seconds REAL,
    discovery_provider TEXT NOT NULL,
    queue_type TEXT NOT NULL DEFAULT 'HISTORICAL' CHECK (queue_type IN ('HISTORICAL', 'NEW_ARRIVAL', 'RETRY')),
    historical_position INTEGER,
    processing_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (processing_status IN ('PENDING', 'PROCESSING', 'COMPLETED', 'FAILED', 'SKIPPED', 'QUOTA_EXHAUSTED', 'BLOCKED')),
    authorization_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (authorization_status IN ('AUTHORIZED', 'PENDING', 'BLOCKED')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    youtube_video_id TEXT,
    youtube_video_url TEXT,
    youtube_privacy_status TEXT DEFAULT 'public',
    drive_file_id TEXT,
    drive_file_url TEXT,
    media_source_url TEXT,
    last_error TEXT,
    lease_token TEXT,
    lease_expires_at INTEGER,
    processed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (profile_id, shortcode)
);

CREATE INDEX IF NOT EXISTS idx_ig_backfill_reels_profile_pos ON ig_backfill_reels(profile_id, queue_type, historical_position ASC);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_reels_status ON ig_backfill_reels(processing_status);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_reels_published_at ON ig_backfill_reels(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_ig_backfill_reels_shortcode ON ig_backfill_reels(shortcode);

-- 3. Checkpoints: exact historical progress tracking per profile
CREATE TABLE IF NOT EXISTS ig_backfill_checkpoints (
    profile_id TEXT PRIMARY KEY REFERENCES ig_backfill_profiles(id) ON DELETE CASCADE,
    last_completed_position INTEGER NOT NULL DEFAULT 0,
    current_processing_reel_id TEXT REFERENCES ig_backfill_reels(id),
    total_inventory_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'IDLE' CHECK (status IN ('IDLE', 'PROCESSING', 'PAUSED', 'COMPLETED', 'ERROR')),
    last_successful_upload_at TEXT,
    next_scheduled_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 4. Daily usage quota enforcement (MAX_UPLOADS_PER_DAY = 5)
CREATE TABLE IF NOT EXISTS ig_backfill_daily_usage (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES ig_backfill_profiles(id) ON DELETE CASCADE,
    usage_date TEXT NOT NULL,
    upload_count INTEGER NOT NULL DEFAULT 0,
    max_daily_limit INTEGER NOT NULL DEFAULT 5,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (profile_id, usage_date)
);

CREATE INDEX IF NOT EXISTS idx_ig_backfill_daily_usage_lookup ON ig_backfill_daily_usage(profile_id, usage_date);

-- 5. Execution runs log
CREATE TABLE IF NOT EXISTS ig_backfill_runs (
    id TEXT PRIMARY KEY,
    profile_id TEXT NOT NULL REFERENCES ig_backfill_profiles(id) ON DELETE CASCADE,
    run_date TEXT NOT NULL,
    start_position INTEGER,
    end_position INTEGER,
    items_attempted INTEGER NOT NULL DEFAULT 0,
    items_succeeded INTEGER NOT NULL DEFAULT 0,
    items_failed INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'COMPLETED', 'PAUSED_QUOTA', 'FAILED')),
    error_details TEXT,
    started_at TEXT NOT NULL DEFAULT (datetime('now')),
    finished_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ig_backfill_runs_profile ON ig_backfill_runs(profile_id, created_at DESC);

-- 6. Individual upload attempt audits & reconciliation log
CREATE TABLE IF NOT EXISTS ig_backfill_upload_attempts (
    id TEXT PRIMARY KEY,
    reel_id TEXT NOT NULL REFERENCES ig_backfill_reels(id) ON DELETE CASCADE,
    profile_id TEXT NOT NULL REFERENCES ig_backfill_profiles(id) ON DELETE CASCADE,
    attempt_number INTEGER NOT NULL,
    attempted_at TEXT NOT NULL DEFAULT (datetime('now')),
    outcome TEXT NOT NULL CHECK (outcome IN ('SUCCESS', 'FAILED', 'UNCERTAIN_RECONCILED', 'ABORTED')),
    youtube_video_id TEXT,
    youtube_status_code INTEGER,
    error_message TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_ig_backfill_attempts_reel ON ig_backfill_upload_attempts(reel_id, attempt_number);

-- 7. Non-Meta discovery provider health tracking
CREATE TABLE IF NOT EXISTS ig_backfill_provider_health (
    provider_name TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'HEALTHY' CHECK (status IN ('HEALTHY', 'DEGRADED', 'DOWN', 'UNCONFIGURED')),
    last_checked_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_error TEXT,
    total_calls INTEGER NOT NULL DEFAULT 0,
    failed_calls INTEGER NOT NULL DEFAULT 0,
    success_rate_percent REAL NOT NULL DEFAULT 100.0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Seed initial health rows for non-Meta providers
INSERT OR IGNORE INTO ig_backfill_provider_health (provider_name, status, last_error)
VALUES
    ('PUBLIC_WEB', 'HEALTHY', NULL),
    ('REMOTE_RESOLVER', 'UNCONFIGURED', 'BACKFILL_RESOLVER_SERVICE_URL not configured'),
    ('DIRECT_MANIFEST', 'HEALTHY', NULL);
