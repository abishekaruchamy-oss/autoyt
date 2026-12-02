/**
 * tests/production-migration-rehearsal.test.ts
 *
 * Pre-Production Safety Audit:
 * Rehearses Production migrations 0006-0017 in exact order on an isolated
 * Production-like offline SQLite database initialized at Migration 0005.
 *
 * Verifies:
 * 1. Exact Production baseline preservation across 0006-0017 replay.
 * 2. Pre-flight backup export & restoration with zero plaintext token leakage.
 * 3. AES-256-GCM OAuth credentials & session URI ciphertext bit-for-bit integrity.
 * 4. Foreign key checks and PRAGMA integrity_check pass cleanly.
 * 5. All new tables & indexes exist cleanly.
 * 6. Existing upload_registry conflicts (PUBLISHED / RECONCILIATION_REQUIRED) are never overwritten.
 * 7. Old Worker (commit 5ce4d9eae / 0005 baseline) SQL queries remain compatible with 0017 schema
 *    and obey paused state across rollback.
 * 8. Reconciled Production configuration SQL enforces paused 2/day 12:00/18:30 IST private defaults.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { GlobalPublishingGateService } from '../src/server/services/globalPublishingGateService';
import { encryptToken, decryptToken } from '../src/lib/crypto';

/**
 * Exact pre-0006 (Migration 0005 baseline) schema matching Production `autoshorts-db`.
 */
const BASELINE_PRE_MIGRATION_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS monitored_profiles (
    id TEXT PRIMARY KEY,
    profile_url TEXT NOT NULL UNIQUE,
    username TEXT NOT NULL,
    display_name TEXT,
    avatar_url TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'PAUSED', 'RESTRICTED', 'NOT_FOUND', 'ERROR')),
    status_reason TEXT,
    is_active_source INTEGER NOT NULL DEFAULT 0,
    last_checked_at TEXT,
    reels_detected_count INTEGER DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_monitored_profiles_active ON monitored_profiles(is_active_source);
CREATE INDEX IF NOT EXISTS idx_monitored_profiles_status ON monitored_profiles(status);

CREATE TABLE IF NOT EXISTS automation_settings (
    id TEXT PRIMARY KEY,
    is_enabled INTEGER NOT NULL DEFAULT 1,
    active_profile_id TEXT REFERENCES monitored_profiles(id) ON DELETE SET NULL,
    polling_interval_minutes INTEGER NOT NULL DEFAULT 30,
    last_successful_check TEXT,
    is_running INTEGER NOT NULL DEFAULT 0,
    lock_acquired_at TEXT,
    max_uploads_per_day INTEGER NOT NULL DEFAULT 5,
    default_visibility TEXT NOT NULL DEFAULT 'public' CHECK (default_visibility IN ('public', 'unlisted', 'private')),
    drive_folder_id TEXT NOT NULL DEFAULT 'root',
    drive_folder_name TEXT NOT NULL DEFAULT 'Instagram Reels Backup',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS reels (
    id TEXT PRIMARY KEY,
    profile_id TEXT REFERENCES monitored_profiles(id) ON DELETE SET NULL,
    reel_id TEXT NOT NULL UNIQUE,
    caption TEXT,
    permalink TEXT NOT NULL,
    media_url TEXT,
    thumbnail_url TEXT,
    duration_seconds REAL,
    published_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reels_profile_id ON reels(profile_id);
CREATE INDEX IF NOT EXISTS idx_reels_published_at ON reels(published_at DESC);
CREATE INDEX IF NOT EXISTS idx_reels_reel_id ON reels(reel_id);

CREATE TABLE IF NOT EXISTS upload_jobs (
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
    drive_file_id TEXT,
    drive_file_url TEXT,
    youtube_video_id TEXT,
    youtube_video_url TEXT,
    status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (status IN (
        'SUBMITTED', 'VALIDATING', 'RESOLVING_MEDIA', 'MEDIA_AVAILABLE',
        'WAITING_FOR_AUTHORIZED_MEDIA', 'ARCHIVING_TO_DRIVE', 'STORED_IN_DRIVE',
        'UPLOADING_TO_YOUTUBE', 'VERIFYING_UPLOAD', 'COMPLETED', 'FAILED',
        'DETECTED', 'DOWNLOADING', 'STORED_DRIVE', 'RETRYING'
    )),
    error_details TEXT,
    retry_count INTEGER NOT NULL DEFAULT 0,
    max_retries INTEGER NOT NULL DEFAULT 3,
    detected_at TEXT NOT NULL,
    completed_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_upload_jobs_status ON upload_jobs(status);
CREATE INDEX IF NOT EXISTS idx_upload_jobs_profile ON upload_jobs(profile_id);

CREATE TABLE IF NOT EXISTS activity_logs (
    id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    message TEXT NOT NULL,
    account_username TEXT,
    details TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_activity_logs_created ON activity_logs(created_at DESC);

CREATE TABLE IF NOT EXISTS integrations_config (
    service_name TEXT PRIMARY KEY,
    is_connected INTEGER NOT NULL DEFAULT 0,
    config_data TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS google_credentials (
    id TEXT PRIMARY KEY DEFAULT 'default',
    encrypted_access_token TEXT NOT NULL,
    encrypted_refresh_token TEXT,
    expires_at INTEGER NOT NULL,
    email TEXT NOT NULL,
    channel_id TEXT,
    channel_title TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS oauth_states (
    state TEXT PRIMARY KEY,
    provider TEXT NOT NULL DEFAULT 'google',
    redirect_uri TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_oauth_states_expires ON oauth_states(expires_at);

CREATE TABLE IF NOT EXISTS d1_migrations (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
);
`;

function sqlLiteral(val: unknown): string {
  if (val === null || val === undefined) return 'NULL';
  if (typeof val === 'number') return Number.isFinite(val) ? String(val) : 'NULL';
  if (typeof val === 'boolean') return val ? '1' : '0';
  return `'${String(val).replace(/'/g, "''")}'`;
}

function exportSqliteDump(db: DatabaseSync): string {
  const objects = db
    .prepare(
      `SELECT type, name, sql FROM sqlite_master
       WHERE name NOT LIKE 'sqlite_%' AND sql IS NOT NULL
       ORDER BY CASE WHEN type = 'table' THEN 0 ELSE 1 END, name`
    )
    .all() as Array<{ type: string; name: string; sql: string }>;

  const lines: string[] = ['PRAGMA foreign_keys = OFF;', 'BEGIN TRANSACTION;'];
  for (const obj of objects) {
    if (obj.type === 'table') {
      lines.push(`${obj.sql};`);
    }
  }
  for (const obj of objects) {
    if (obj.type === 'table') {
      const rows = db.prepare(`SELECT * FROM "${obj.name}"`).all() as Record<string, unknown>[];
      for (const row of rows) {
        const cols = Object.keys(row);
        const colList = cols.map((c) => `"${c}"`).join(', ');
        const valList = cols.map((c) => sqlLiteral(row[c])).join(', ');
        lines.push(`INSERT INTO "${obj.name}" (${colList}) VALUES (${valList});`);
      }
    }
  }
  for (const obj of objects) {
    if (obj.type !== 'table') {
      lines.push(`${obj.sql};`);
    }
  }
  lines.push('COMMIT;', 'PRAGMA foreign_keys = ON;');
  return lines.join('\n');
}

async function runProductionMigrationRehearsal() {
  console.log('================================================================');
  console.log('AUTOSHORTS — PRODUCTION MIGRATION REHEARSAL (0006 -> 0018)');
  console.log('================================================================\n');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoshorts-mig-rehearsal-'));
  const rehearsalDbPath = path.join(tmpDir, 'rehearsal-prod-clone.sqlite');
  const restoredDbPath = path.join(tmpDir, 'restored-backup.sqlite');
  const dumpSqlPath = path.join(tmpDir, 'pre_migration_backup.sql');

  const migrationsDir = path.join(__dirname, '..', 'db', 'migrations');
  const allMigrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => /^\d{4}_.*\.sql$/.test(f))
    .sort();
  const baselinePrePhase11EMigrations = allMigrationFiles.filter((f) => {
    const num = Number(f.slice(0, 4));
    return Number.isFinite(num) && num <= 19;
  });
  assert.ok(
    baselinePrePhase11EMigrations.length === 19 && allMigrationFiles.length >= 19,
    `Expected baseline migrations 0001..0019 plus any Staging hardening migrations, found ${allMigrationFiles.length}`
  );

  const plainDriveAccess = 'ya29.synthetic_prod_drive_access_tok_do_not_leak';
  const plainDriveRefresh = '1//synthetic_prod_drive_refresh_tok_do_not_leak';
  const plainYtAccess = 'ya29.synthetic_prod_yt_access_tok_do_not_leak';
  const plainYtRefresh = '1//synthetic_prod_yt_refresh_tok_do_not_leak';
  const plainSessUri1 = 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=sim_prod_sess_1';

  const origEnv = process.env.ENVIRONMENT;
  let db: DatabaseSync | null = null;
  let restoredDb: DatabaseSync | null = null;
  try {
    delete process.env.ENVIRONMENT;
    // =========================================================================
    // STEP 1: Build exact Migration 0005 Production-like offline SQLite DB
    // =========================================================================
    console.log('[Step 1] Building isolated Production-like D1 baseline (migrations 0001..0005)...');
    db = new DatabaseSync(rehearsalDbPath);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(BASELINE_PRE_MIGRATION_SCHEMA_SQL);

    db.prepare(`INSERT INTO automation_settings (id, is_enabled, polling_interval_minutes, is_running, max_uploads_per_day, default_visibility, drive_folder_id, drive_folder_name) VALUES ('default', 0, 30, 0, 5, 'public', 'root', 'Instagram Reels Backup')`).run();
    db.prepare(`INSERT INTO integrations_config (service_name, is_connected, config_data) VALUES ('google_drive', 1, '{"connected":true}')`).run();
    db.prepare(`INSERT INTO integrations_config (service_name, is_connected, config_data) VALUES ('youtube', 1, '{"connected":true}')`).run();
    db.prepare(`INSERT INTO integrations_config (service_name, is_connected, config_data) VALUES ('meta', 0, '{"connected":false}')`).run();

    for (const file of allMigrationFiles.slice(0, 5)) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      db.exec(sql);
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(file);
    }

    // Seed exact Production OAuth ciphertexts (AES-256-GCM) & legacy row
    const encDriveAcc = encryptToken(plainDriveAccess);
    const encDriveRef = encryptToken(plainDriveRefresh);
    const encYtAcc = encryptToken(plainYtAccess);
    const encYtRef = encryptToken(plainYtRefresh);
    const encSess1 = encryptToken(plainSessUri1);

    db.prepare(`INSERT INTO google_service_credentials (service, encrypted_access_token, encrypted_refresh_token, expires_at, email, scope) VALUES ('drive', ?, ?, ?, 'ops-drive@example.com', 'https://www.googleapis.com/auth/drive.file')`).run(encDriveAcc, encDriveRef, Date.now() + 3600_000);
    db.prepare(`INSERT INTO google_service_credentials (service, encrypted_access_token, encrypted_refresh_token, expires_at, email, channel_id, channel_title, scope) VALUES ('youtube', ?, ?, ?, 'ops-yt@example.com', 'UCggMo0wtdbONWOM-aKns4uA', 'Tfilm', 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload')`).run(encYtAcc, encYtRef, Date.now() + 3600_000);
    db.prepare(`INSERT INTO google_credentials (id, encrypted_access_token, encrypted_refresh_token, expires_at, email, channel_id, channel_title) VALUES ('default', ?, ?, ?, 'ops-yt@example.com', 'UCggMo0wtdbONWOM-aKns4uA', 'Tfilm')`).run(encYtAcc, encYtRef, Date.now() + 3600_000);
    db.prepare(`INSERT INTO operator_rights_declarations (id, operator_identity, policy_version, status, declaration_text, declared_at) VALUES ('decl_prod_1', 'operator@example.com', '1.0.0', 'ACTIVE', 'Standing operator confirmation', '2026-11-19T15:00:00.000Z')`).run();

    // Seed 9 Production-like upload_jobs (5 COMPLETED, 3 FAILED, 1 MEDIA_AVAILABLE) & 31 activity_logs
    const prodCompleted = [
      ['job_p1', 'Df22NkrBxal', 'rQVnDxfTrWA', '2026-11-19T15:42:46.000Z'],
      ['job_p2', 'Df3EBmDTk48', 'TibusERcf2I', '2026-11-19T16:54:22.000Z'],
      ['job_p3', 'Df8NiUoN90t', 'b93oN0GCHj4', '2026-11-20T14:00:34.000Z'],
      ['job_p4', 'Df7_0cXBHbW', 'Uo16Tp9ehGc', '2026-11-20T17:53:12.000Z'],
      ['job_p5', 'Df7yGyyuAJq', 'onfkRL6Lync', '2026-11-21T06:22:12.000Z'],
    ] as const;

    for (const [id, sc, yt, completedAt] of prodCompleted) {
      db.prepare(`
        INSERT INTO upload_jobs (
          id, reel_id, account_username, caption, original_reel_url, shortcode,
          rights_confirmed, drive_file_id, drive_file_url, youtube_video_id, youtube_video_url,
          encrypted_youtube_upload_session_uri, youtube_privacy_status, status, detected_at, completed_at
        ) VALUES (?, ?, 'zackdfilms', ?, ?, ?, 1, ?, ?, ?, ?, ?, 'public', 'COMPLETED', ?, ?)
      `).run(
        id,
        `reel_${sc}`,
        `Prod Short ${sc}`,
        `https://www.instagram.com/reel/${sc}/`,
        sc,
        `drv_${sc}`,
        `https://drive.google.com/file/d/drv_${sc}/view`,
        yt,
        `https://youtube.com/shorts/${yt}`,
        encSess1,
        completedAt,
        completedAt
      );
    }

    const prodIncomplete = [
      ['job_f1', 'Dfp-R-Ox_FY', 'FAILED'],
      ['job_f2', 'Df7dhkmJjoy', 'FAILED'],
      ['job_f3', 'Df-yTeCoCZ_', 'FAILED'],
      ['job_m1', 'DgAnFm8PZkv', 'MEDIA_AVAILABLE'],
    ] as const;
    for (const [id, sc, st] of prodIncomplete) {
      db.prepare(`
        INSERT INTO upload_jobs (
          id, reel_id, account_username, caption, original_reel_url, shortcode,
          rights_confirmed, status, detected_at
        ) VALUES (?, ?, 'zackdfilms', ?, ?, ?, 1, ?, '2026-11-21T08:00:00.000Z')
      `).run(id, `reel_${sc}`, `Pending/Failed ${sc}`, `https://www.instagram.com/reel/${sc}/`, sc, st);
    }

    for (let i = 1; i <= 31; i++) {
      db.prepare(`INSERT INTO activity_logs (id, event_type, message, account_username) VALUES (?, 'SYNC_TRIGGERED', ?, 'zackdfilms')`).run(`act_${i}`, `Log entry ${i}`);
    }
    console.log('  ✓ Baseline 0001..0005 DB ready (9 upload_jobs, 2 GSC OAuth rows, 31 activity_logs).');

    // =========================================================================
    // STEP 2: Backup Export & Restoration Rehearsal + Zero Plaintext Secrets
    // =========================================================================
    console.log('[Step 2] Exporting pre-migration SQL backup & rehearsing full restoration...');
    const dumpSql = exportSqliteDump(db);
    fs.writeFileSync(dumpSqlPath, dumpSql, 'utf8');
    assert.ok(!dumpSql.includes(plainDriveAccess), 'Backup SQL must NEVER contain plaintext Drive access token');
    assert.ok(!dumpSql.includes(plainDriveRefresh), 'Backup SQL must NEVER contain plaintext Drive refresh token');
    assert.ok(!dumpSql.includes(plainYtAccess), 'Backup SQL must NEVER contain plaintext YouTube access token');
    assert.ok(!dumpSql.includes(plainYtRefresh), 'Backup SQL must NEVER contain plaintext YouTube refresh token');
    assert.ok(!dumpSql.includes(plainSessUri1), 'Backup SQL must NEVER contain plaintext session URI');
    assert.ok(dumpSql.includes(encDriveAcc), 'Backup SQL must contain AES-256-GCM ciphertext intact');

    restoredDb = new DatabaseSync(restoredDbPath);
    restoredDb.exec(dumpSql);
    restoredDb.exec('PRAGMA foreign_keys = ON;');
    const restoredIntegrity = restoredDb.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
    assert.strictEqual(restoredIntegrity.integrity_check, 'ok');
    assert.deepStrictEqual(restoredDb.prepare('PRAGMA foreign_key_check;').all(), []);
    const restoredJobsCnt = (restoredDb.prepare('SELECT COUNT(*) as cnt FROM upload_jobs').get() as any).cnt;
    assert.strictEqual(restoredJobsCnt, 9);
    const restoredYtRow = restoredDb.prepare("SELECT encrypted_access_token FROM google_service_credentials WHERE service='youtube'").get() as any;
    assert.strictEqual(decryptToken(restoredYtRow.encrypted_access_token), plainYtAccess);
    restoredDb.close();
    restoredDb = null;
    console.log('  ✓ Backup SQL zero-plaintext check & restore-from-dump rehearsal passed.');

    // =========================================================================
    // STEP 3: Replay Migrations 0006 -> 0019 IN EXACT ORDER
    // =========================================================================
    console.log('[Step 3] Replaying migrations 0006..0019 in order against baseline copy...');
    for (const file of baselinePrePhase11EMigrations.slice(5)) {
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      db.exec(sql);
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(file);
    }

    const fkErrors = db.prepare('PRAGMA foreign_key_check;').all();
    assert.deepStrictEqual(fkErrors, [], `Foreign key errors detected after 0006..0019: ${JSON.stringify(fkErrors)}`);
    const integrity = db.prepare('PRAGMA integrity_check;').get() as { integrity_check: string };
    assert.strictEqual(integrity.integrity_check, 'ok');

    // Verify all expected new tables & indexes exist
    const objects = db
      .prepare("SELECT type, name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'")
      .all() as Array<{ type: string; name: string }>;
    const tableSet = new Set(objects.filter((o) => o.type === 'table').map((o) => o.name));
    const indexSet = new Set(objects.filter((o) => o.type === 'index').map((o) => o.name));

    const requiredTables = [
      'bulk_batches',
      'bulk_queue_items',
      'ig_backfill_profiles',
      'ig_backfill_reels',
      'ig_backfill_checkpoints',
      'ig_backfill_daily_usage',
      'ig_backfill_runs',
      'ig_backfill_upload_attempts',
      'ig_backfill_provider_health',
      'ig_backfill_consumed_receipts',
      'automation_batches',
      'automation_batch_items',
      'drive_video_queue',
      'video_ai_metadata',
      'daily_publishing_quota',
      'drive_upload_records',
      'apify_accounts',
      'instagram_sources',
      'master_reels',
      'historical_backfill_cursor',
      'apify_webhook_events',
      'apify_usage_records',
      'old_videos_publishing_settings',
      'publishing_schedule_settings',
      'upload_registry',
      'global_publishing_slot_reservations',
      'global_publishing_quota_receipts',
    ];
    for (const tbl of requiredTables) {
      assert.ok(tableSet.has(tbl), `Missing expected migrated table: ${tbl}`);
    }

    const requiredIndexes = [
      'idx_upload_jobs_unique_reel_id',
      'idx_upload_jobs_unique_shortcode',
      'idx_upload_reg_shortcode',
      'idx_upload_reg_reel_id',
      'idx_upload_reg_yt_id',
      'idx_global_res_date_slot',
      'idx_global_res_reel_key',
      'idx_global_quota_receipts_root',
      'idx_global_quota_receipts_date',
      'idx_drive_queue_fifo',
    ];
    for (const idx of requiredIndexes) {
      assert.ok(indexSet.has(idx), `Missing expected index: ${idx}`);
    }

    // Verify zero loss & bit-for-bit OAuth ciphertext preservation
    assert.strictEqual((db.prepare('SELECT COUNT(*) as c FROM upload_jobs').get() as any).c, 9);
    assert.strictEqual((db.prepare("SELECT COUNT(*) as c FROM upload_jobs WHERE status='COMPLETED'").get() as any).c, 5);
    assert.strictEqual((db.prepare('SELECT COUNT(*) as c FROM activity_logs').get() as any).c, 31);
    assert.strictEqual((db.prepare('SELECT COUNT(*) as c FROM operator_rights_declarations').get() as any).c, 1);

    const postDriveCred = db.prepare("SELECT * FROM google_service_credentials WHERE service='drive'").get() as any;
    const postYtCred = db.prepare("SELECT * FROM google_service_credentials WHERE service='youtube'").get() as any;
    const postLegacyCred = db.prepare("SELECT * FROM google_credentials WHERE id='default'").get() as any;
    assert.strictEqual(postDriveCred.encrypted_access_token, encDriveAcc);
    assert.strictEqual(postDriveCred.encrypted_refresh_token, encDriveRef);
    assert.strictEqual(postYtCred.encrypted_access_token, encYtAcc);
    assert.strictEqual(postYtCred.encrypted_refresh_token, encYtRef);
    assert.strictEqual(decryptToken(postDriveCred.encrypted_access_token), plainDriveAccess);
    assert.strictEqual(decryptToken(postYtCred.encrypted_refresh_token), plainYtRefresh);
    assert.strictEqual(decryptToken(postLegacyCred.encrypted_access_token), plainYtAccess);
    const postJobSess = db.prepare("SELECT encrypted_youtube_upload_session_uri FROM upload_jobs WHERE id='job_p1'").get() as any;
    assert.strictEqual(postJobSess.encrypted_youtube_upload_session_uri, encSess1);
    assert.strictEqual(decryptToken(postJobSess.encrypted_youtube_upload_session_uri), plainSessUri1);
    const uploadCols = (db.prepare("PRAGMA table_info('upload_jobs')").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(uploadCols.includes('ai_youtube_title'), 'Migration 0018 column ai_youtube_title missing');
    assert.ok(uploadCols.includes('ai_originality_status'), 'Migration 0018 column ai_originality_status missing');
    assert.ok(uploadCols.includes('publishing_mode'), 'Migration 0018 column publishing_mode missing');
    console.log('  ✓ Migrations 0006..0018 applied cleanly; all tables, indexes, rows, and AES ciphertexts preserved.');

    // =========================================================================
    // STEP 4: Verify upload_registry conflicts are NEVER overwritten
    // =========================================================================
    console.log('[Step 4] Verifying existing upload_registry conflict rows are never overwritten...');
    const d1 = createSqliteD1Adapter(db);
    Repository.resetDemo();
    Repository.setD1Database(d1);

    // Simulate pre-existing reconciliation lock on Df22NkrBxal in upload_registry
    db.prepare(`
      INSERT INTO upload_registry (
        id, shortcode, reel_id, youtube_video_id, acquisition_source, publishing_status
      ) VALUES ('pre_conflict_df22', 'Df22NkrBxal', 'reel_Df22NkrBxal', NULL, 'BACKFILL', 'RECONCILIATION_REQUIRED')
    `).run();

    // Legacy backfill SQL uses INSERT OR IGNORE -> preserves existing conflict row, inserts remaining 4 completed videos
    db.exec(`
      INSERT OR IGNORE INTO upload_registry (
        id, shortcode, reel_id, youtube_video_id, youtube_video_url, drive_file_id,
        acquisition_source, publishing_status, job_id, upload_timestamp
      )
      SELECT
        'reg_' || shortcode, shortcode, reel_id, youtube_video_id, youtube_video_url,
        drive_file_id, 'LEGACY_PRODUCTION', 'PUBLISHED', id, completed_at
      FROM upload_jobs
      WHERE status = 'COMPLETED' AND youtube_video_id IS NOT NULL;
    `);

    const conflictRow = db.prepare("SELECT * FROM upload_registry WHERE shortcode = 'Df22NkrBxal'").get() as any;
    assert.strictEqual(conflictRow.id, 'pre_conflict_df22', 'Existing conflict row ID must be preserved');
    assert.strictEqual(conflictRow.publishing_status, 'RECONCILIATION_REQUIRED', 'Existing RECONCILIATION_REQUIRED status must NEVER be overwritten by legacy backfill');
    const regCount = (db.prepare('SELECT COUNT(*) as c FROM upload_registry').get() as any).c;
    assert.strictEqual(regCount, 5, 'Remaining 4 legacy completed uploads must seed cleanly without touching conflict row');

    // Verify Repository.upsertUploadRegistry also protects PUBLISHED / RECONCILIATION_REQUIRED
    const guarded = await Repository.upsertUploadRegistry({
      shortcode: 'Df22NkrBxal',
      reel_id: 'reel_Df22NkrBxal',
      publishing_status: 'FAILED',
    });
    assert.strictEqual(guarded.publishing_status, 'RECONCILIATION_REQUIRED');
    const pubGuarded = await Repository.upsertUploadRegistry({
      shortcode: 'Df3EBmDTk48',
      reel_id: 'reel_Df3EBmDTk48',
      publishing_status: 'FAILED',
    });
    assert.strictEqual(pubGuarded.publishing_status, 'PUBLISHED');
    console.log('  ✓ Existing upload_registry conflicts & PUBLISHED rows strictly preserved.');

    // =========================================================================
    // STEP 5: Apply Reconciled Production Configuration SQL & Verify Old Worker Compatibility
    // =========================================================================
    console.log('[Step 5] Verifying configuration reconciliation SQL & Old Worker (0005) schema compatibility...');
    db.exec(`
      UPDATE automation_settings
      SET is_enabled = 0,
          is_running = 0,
          max_uploads_per_day = 2,
          default_visibility = 'private',
          updated_at = datetime('now')
      WHERE id = 'default';

      INSERT OR REPLACE INTO publishing_schedule_settings (
        id, is_enabled, daily_target, timezone, slots_json, min_interval_hours,
        weekly_target, apply_to_historical, apply_to_new, updated_at
      ) VALUES (
        'default', 0, 2, 'Asia/Kolkata', '["12:00","18:30"]', 6.0, 14, 1, 1, datetime('now')
      );

      UPDATE old_videos_publishing_settings
      SET is_historical_publishing_enabled = 0,
          max_historical_per_day = 2,
          updated_at = datetime('now')
      WHERE id = 'default';

      UPDATE ig_backfill_daily_usage
      SET max_daily_limit = 2,
          updated_at = datetime('now')
      WHERE max_daily_limit > 2;
    `);

    const autoCfg = db.prepare("SELECT * FROM automation_settings WHERE id = 'default'").get() as any;
    const schedCfg = db.prepare("SELECT * FROM publishing_schedule_settings WHERE id = 'default'").get() as any;
    const oldVidCfg = db.prepare("SELECT * FROM old_videos_publishing_settings WHERE id = 'default'").get() as any;
    assert.strictEqual(autoCfg.is_enabled, 0);
    assert.strictEqual(autoCfg.manual_publish_enabled, 0);
    assert.strictEqual(autoCfg.is_running, 0);
    assert.strictEqual(autoCfg.max_uploads_per_day, 2);
    assert.strictEqual(autoCfg.default_visibility, 'private');
    assert.strictEqual(schedCfg.is_enabled, 0);
    assert.strictEqual(schedCfg.daily_target, 2);
    assert.strictEqual(schedCfg.slots_json, '["12:00","18:30"]');
    assert.strictEqual(schedCfg.timezone, 'Asia/Kolkata');
    assert.strictEqual(schedCfg.min_interval_hours, 6);
    assert.strictEqual(schedCfg.weekly_target, 14);
    assert.strictEqual(oldVidCfg.is_historical_publishing_enabled, 0);
    assert.strictEqual(oldVidCfg.max_historical_per_day, 2);

    // Confirm GlobalPublishingGateService refuses dispatches when paused
    const gateDecision = await GlobalPublishingGateService.evaluatePublishGate({
      nowMs: Date.UTC(2026, 10, 28, 6, 30, 0),
    });
    assert.strictEqual(gateDecision.allowed, false);
    assert.strictEqual(gateDecision.code, 'PAUSED');

    // Execute exact Nov 20 Old Worker (0005-era, commit 5ce4d9eae) SQL queries against the migrated 0017 schema
    const oldAuto = db.prepare("SELECT * FROM automation_settings WHERE id = 'default'").get() as any;
    assert.strictEqual(oldAuto.is_enabled, 0, 'Old Worker rollback MUST observe is_enabled=0 on automation_settings');
    assert.strictEqual(oldAuto.max_uploads_per_day, 2);
    assert.strictEqual(oldAuto.default_visibility, 'private');

    const oldJobs = db.prepare('SELECT * FROM upload_jobs').all() as any[];
    assert.strictEqual(oldJobs.length, 9);

    // Exact 0005 INSERT INTO upload_jobs omitting bulk_batch_id / bulk_item_id columns added in 0006
    db.prepare(`
      INSERT OR IGNORE INTO upload_jobs (
        id, reel_id, profile_id, account_username, caption,
        thumbnail_url, original_reel_url, shortcode, media_source_type,
        rights_confirmed, drive_file_id, drive_file_url, youtube_video_id,
        youtube_video_url, encrypted_youtube_upload_session_uri, status, error_details, retry_count, max_retries,
        detected_at, completed_at, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'PUBLIC_PROBE', 1, NULL, NULL, NULL, NULL, NULL, 'MEDIA_AVAILABLE', NULL, 0, 3, datetime('now'), NULL, datetime('now'), datetime('now'))
    `).run('old_compat_1', 'reel_OldCompat1', 'creator', 'Old Worker Compat', 'https://thumb.example.com/t.jpg', 'https://www.instagram.com/reel/OldCompat1/', 'OldCompat1');

    const compatInserted = db.prepare("SELECT * FROM upload_jobs WHERE id = 'old_compat_1'").get() as any;
    assert.strictEqual(compatInserted.status, 'MEDIA_AVAILABLE');
    db.prepare("DELETE FROM upload_jobs WHERE id = 'old_compat_1'").run();

    const oldCompletedCount = (
      db
        .prepare("SELECT COUNT(*) as cnt FROM upload_jobs WHERE status = 'COMPLETED' AND COALESCE(completed_at, updated_at, created_at) >= ?")
        .get('2026-11-19T00:00:00.000Z') as any
    ).cnt;
    assert.strictEqual(oldCompletedCount, 5);
    assert.ok(db.prepare("SELECT * FROM google_service_credentials WHERE service = 'youtube'").get());
    assert.ok(db.prepare('SELECT * FROM operator_rights_declarations ORDER BY updated_at DESC LIMIT 1').get());

    db.close();
    db = null;
    console.log('  ✓ Reconciled Production configuration verified & Old Worker (0005) compatibility confirmed.');
    console.log('\n================================================================');
    console.log('✓ PRODUCTION MIGRATION REHEARSAL PASSED CLEANLY');
    console.log('================================================================');
  } finally {
    if (origEnv !== undefined) process.env.ENVIRONMENT = origEnv;
    else delete process.env.ENVIRONMENT;
    try {
      restoredDb?.close();
    } catch {}
    try {
      db?.close();
    } catch {}
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {}
  }
}

runProductionMigrationRehearsal().catch((err) => {
  console.error('\n❌ PRODUCTION MIGRATION REHEARSAL FAILED:', err);
  process.exit(1);
});
