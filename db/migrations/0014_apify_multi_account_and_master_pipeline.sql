-- Migration 0014: Apify Multi-Account Integration, Master Reels Pipeline, and Old Videos Manager
-- Provides isolated multi-account Apify credential management, Instagram source routing,
-- unified Reel deduplication, persistent historical backfill cursor, webhook idempotency, and usage accounting.

-- 1. Apify Connected Accounts (AES-256-GCM Encrypted at rest)
CREATE TABLE IF NOT EXISTS apify_accounts (
    id TEXT PRIMARY KEY,
    account_name TEXT NOT NULL,
    user_id TEXT,
    username TEXT,
    encrypted_api_token TEXT NOT NULL,
    plan_type TEXT NOT NULL DEFAULT 'FREE',
    monthly_budget_usd REAL NOT NULL DEFAULT 5.0,
    current_month_usage_usd REAL NOT NULL DEFAULT 0.0,
    is_default INTEGER NOT NULL DEFAULT 0,
    is_active INTEGER NOT NULL DEFAULT 1,
    connection_status TEXT NOT NULL DEFAULT 'CONNECTED' CHECK (connection_status IN (
        'CONNECTED', 'INVALID', 'DISCONNECTED', 'RATE_LIMITED', 'ERROR'
    )),
    last_validated_at TEXT,
    last_successful_run_at TEXT,
    last_error TEXT,
    actor_permissions_json TEXT DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_apify_accounts_status ON apify_accounts(is_active, connection_status);
CREATE INDEX IF NOT EXISTS idx_apify_accounts_default ON apify_accounts(is_default);

-- 2. Monitored Instagram Sources (Mapped to Apify Scrapers)
CREATE TABLE IF NOT EXISTS instagram_sources (
    id TEXT PRIMARY KEY,
    profile_url TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL,
    display_name TEXT,
    avatar_url TEXT,
    assigned_apify_account_id TEXT REFERENCES apify_accounts(id) ON DELETE SET NULL,
    scraper_actor_id TEXT NOT NULL DEFAULT 'apify/instagram-scraper',
    scraper_task_id TEXT,
    monitoring_frequency_hours INTEGER NOT NULL DEFAULT 6,
    max_batch_size INTEGER NOT NULL DEFAULT 100,
    is_monitoring_enabled INTEGER NOT NULL DEFAULT 1,
    is_backfill_enabled INTEGER NOT NULL DEFAULT 0,
    total_reels_discovered INTEGER NOT NULL DEFAULT 0,
    last_monitored_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_instagram_sources_username ON instagram_sources(username);
CREATE INDEX IF NOT EXISTS idx_instagram_sources_active ON instagram_sources(is_monitoring_enabled);

-- 3. Unified Master Reel Database (Single Source of Truth for New & Historical Reels)
CREATE TABLE IF NOT EXISTS master_reels (
    id TEXT PRIMARY KEY,
    shortcode TEXT NOT NULL UNIQUE,
    media_id TEXT,
    source_id TEXT REFERENCES instagram_sources(id) ON DELETE CASCADE,
    source_username TEXT NOT NULL,
    canonical_url TEXT NOT NULL,
    video_url TEXT, -- Short-lived Meta signed URL (34-36h TTL)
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
    rights_confirmed INTEGER NOT NULL DEFAULT 1,
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    lease_token TEXT,
    lease_expires_at INTEGER,
    last_error TEXT,
    archived_at TEXT,
    published_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_master_reels_shortcode ON master_reels(shortcode);
CREATE INDEX IF NOT EXISTS idx_master_reels_source ON master_reels(source_id);
CREATE INDEX IF NOT EXISTS idx_master_reels_acq_status ON master_reels(acquisition_status);
CREATE INDEX IF NOT EXISTS idx_master_reels_pub_status ON master_reels(publishing_status);
CREATE INDEX IF NOT EXISTS idx_master_reels_published_at ON master_reels(original_published_at ASC);

-- 4. Persistent Historical Backfill Cursor
CREATE TABLE IF NOT EXISTS historical_backfill_cursor (
    source_id TEXT PRIMARY KEY REFERENCES instagram_sources(id) ON DELETE CASCADE,
    cursor_position TEXT,
    last_scraped_timestamp TEXT,
    oldest_timestamp_reached TEXT,
    status TEXT NOT NULL DEFAULT 'IDLE' CHECK (status IN (
        'IDLE', 'RUNNING', 'PAUSED', 'COMPLETED', 'FAILED'
    )),
    batch_size INTEGER NOT NULL DEFAULT 100,
    total_discovered_count INTEGER NOT NULL DEFAULT 0,
    total_archived_count INTEGER NOT NULL DEFAULT 0,
    current_batch_count INTEGER NOT NULL DEFAULT 0,
    max_cost_limit_usd REAL NOT NULL DEFAULT 5.0,
    accumulated_cost_usd REAL NOT NULL DEFAULT 0.0,
    last_error TEXT,
    last_run_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- 5. Idempotent Apify Webhook Events
CREATE TABLE IF NOT EXISTS apify_webhook_events (
    id TEXT PRIMARY KEY,
    event_id TEXT UNIQUE,
    apify_account_id TEXT REFERENCES apify_accounts(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    run_id TEXT,
    actor_id TEXT,
    dataset_id TEXT,
    payload_json TEXT,
    processing_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (processing_status IN (
        'PENDING', 'PROCESSED', 'FAILED', 'IGNORED'
    )),
    reels_discovered_count INTEGER DEFAULT 0,
    error_details TEXT,
    received_at TEXT NOT NULL DEFAULT (datetime('now')),
    processed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_apify_webhooks_run ON apify_webhook_events(run_id);
CREATE INDEX IF NOT EXISTS idx_apify_webhooks_status ON apify_webhook_events(processing_status);

-- 6. Apify Usage & Cost Tracking Records
CREATE TABLE IF NOT EXISTS apify_usage_records (
    id TEXT PRIMARY KEY,
    apify_account_id TEXT NOT NULL REFERENCES apify_accounts(id) ON DELETE CASCADE,
    run_id TEXT NOT NULL,
    actor_id TEXT NOT NULL,
    workflow_type TEXT CHECK (workflow_type IN (
        'NEW_REEL_MONITOR', 'HISTORICAL_BACKFILL', 'EXPIRED_URL_RECOVERY', 'TEST'
    )),
    charge_usd REAL NOT NULL DEFAULT 0.0,
    dataset_items_count INTEGER NOT NULL DEFAULT 0,
    duration_seconds REAL,
    recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_apify_usage_account ON apify_usage_records(apify_account_id, recorded_at);

-- 7. Old Videos Manager Publishing Settings
CREATE TABLE IF NOT EXISTS old_videos_publishing_settings (
    id TEXT PRIMARY KEY DEFAULT 'default',
    is_historical_publishing_enabled INTEGER NOT NULL DEFAULT 0,
    is_historical_archiving_enabled INTEGER NOT NULL DEFAULT 1,
    publishing_strategy TEXT NOT NULL DEFAULT 'OLDEST_FIRST' CHECK (publishing_strategy IN (
        'OLDEST_FIRST', 'NEWEST_FIRST', 'MIXED_RATIO'
    )),
    max_historical_per_day INTEGER NOT NULL DEFAULT 3,
    date_range_start TEXT,
    date_range_end TEXT,
    mix_ratio_historical INTEGER DEFAULT 1,
    mix_ratio_new INTEGER DEFAULT 1,
    scheduled_activation_time TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Seed default old videos settings
INSERT OR IGNORE INTO old_videos_publishing_settings (
    id, is_historical_publishing_enabled, is_historical_archiving_enabled,
    publishing_strategy, max_historical_per_day
) VALUES (
    'default', 0, 1, 'OLDEST_FIRST', 3
);
