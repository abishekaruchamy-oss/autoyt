/**
 * tests/phase11l10b-ui-truth.test.ts
 *
 * Offline verification suite for AutoShorts Phase 11L.10B:
 * 1. Readiness vs. Daily Quota split (`integrations_ready` vs `daily_quota_reached`).
 * 2. UnifiedIngestionService accurate backlog semantics (`isCatalogBacklog`, `sourceAuthorized`,
 *    no false `Blocked: Drive archive missing` on healthy queued/backlog items, `retryingCount` excludes
 *    `PERMANENTLY_FAILED`, and `legacyUnconfirmedJobsCount` excludes active `master_reels` catalog backlog).
 * 3. `reconcileProfileWithSources` prefers linked `instagram_sources.total_reels_discovered` over stale
 *    legacy `monitored_profiles.reels_detected_count`.
 * 4. `OldVideosManagerService.getDashboardSummary` counts rows with `drive_file_id` in `archivedCount`.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { encryptToken } from '../src/lib/crypto';
import { buildScheduleForDailyTarget } from '../src/lib/publishingSchedule';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { UnifiedIngestionService } from '../src/server/ingestion/unifiedIngestion';
import { OldVideosManagerService } from '../src/server/services/oldVideosManagerService';

function setupFreshDb() {
  const raw = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  raw.exec(schema);
  const d1 = createSqliteD1Adapter(raw as any);
  Repository.resetDemo();
  setD1Database(d1);
  return { raw, d1 };
}

async function runTests() {
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';
  process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret-11l10b';
  process.env.ADMIN_ACCESS_KEY = 'test-admin-key-11l10b';
  process.env.ADMIN_SESSION_SECRET = 'test-admin-session-secret-11l10b';
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_SCHEDULED_POLLING;
  delete process.env.ENVIRONMENT;

  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11L.10B — LIVE UI TRUTH & SEMANTICS TESTS');
  console.log('================================================================\n');

  try {
    // -------------------------------------------------------------------------
    // Test 1: Integrations Ready vs Daily Quota Reached split
    // -------------------------------------------------------------------------
    console.log('[Test 1] ExecutionReadiness separates integrations_ready from daily_quota_reached...');
    {
      const { raw } = setupFreshDb();
      await Repository.addMonitoredProfile('https://www.instagram.com/zackdfilms/', '@zackdfilms');

      const notConnected = await Repository.evaluateExecutionReadiness();
      assert.strictEqual(notConnected.ready_for_live_upload, false);
      assert.strictEqual(notConnected.integrations_ready, false);

      const nowMs = Date.now();
      await Repository.saveGoogleServiceCredentials({
        service: 'drive',
        encryptedAccessToken: encryptToken('drv-tok'),
        encryptedRefreshToken: encryptToken('drv-ref'),
        expiresAt: nowMs + 3600_000,
        email: 'ops@example.com',
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      await Repository.saveGoogleServiceCredentials({
        service: 'youtube',
        encryptedAccessToken: encryptToken('yt-tok'),
        encryptedRefreshToken: encryptToken('yt-ref'),
        expiresAt: nowMs + 3600_000,
        email: 'yt@example.com',
        channelId: 'UC_11L10B',
        channelTitle: 'TestChannel',
        scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
      });

      const built = buildScheduleForDailyTarget(3);
      await Repository.updatePublishingScheduleSettings({
        is_enabled: true,
        daily_target: 3,
        slots: built.slots,
        min_interval_hours: built.min_interval_hours,
        weekly_target: 21,
        timezone: 'Asia/Kolkata',
      });
      await Repository.updateAutomationSettings({
        is_enabled: true,
        polling_interval_minutes: 30,
        default_visibility: 'public',
        drive_folder_name: 'Instagram Reels Backup',
      });

      const utcTodayPrefix = new Date().toISOString().slice(0, 10);
      for (let i = 1; i <= 3; i++) {
        const ts = `${utcTodayPrefix}T0${i}:00:00.000Z`;
        raw.prepare(`
          INSERT INTO upload_jobs (
            id, original_reel_url, shortcode, reel_id, account_username,
            status, rights_confirmed, rights_status, youtube_video_id, detected_at, completed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'zackdfilms', 'COMPLETED', 1, 'RIGHTS_CONFIRMED', ?, ?, ?, ?, ?)
        `).run(
          `job_q_${i}`,
          `https://www.instagram.com/reel/ScQ${i}/`,
          `ScQ${i}`,
          `reel_q_${i}`,
          `yt_q_${i}`,
          ts,
          ts,
          ts,
          ts
        );
      }

      const quotaMet = await Repository.evaluateExecutionReadiness();
      assert.strictEqual(quotaMet.ready_for_live_upload, false);
      assert.strictEqual(quotaMet.integrations_ready, true, 'Integrations must remain ready when quota is met');
      assert.strictEqual(quotaMet.daily_quota_reached, true, 'daily_quota_reached must be true at 3/3');
      assert.strictEqual(quotaMet.daily_uploads_used, 3);
      assert.strictEqual(quotaMet.daily_upload_limit, 3);
      console.log('  ✓ PASS: integrations_ready=true cleanly distinguished from daily_quota_reached=true');
    }

    // -------------------------------------------------------------------------
    // Test 2 & 3: UnifiedIngestionService backlog, retries, rights & profile reconciliation
    // -------------------------------------------------------------------------
    console.log('[Test 2] UnifiedIngestionService excludes PERMANENTLY_FAILED retries & active backlog from legacy...');
    {
      const { raw } = setupFreshDb();
      const profile = await Repository.addMonitoredProfile('https://www.instagram.com/zackdfilms/', '@zackdfilms');
      raw.prepare(`UPDATE monitored_profiles SET reels_detected_count = 98 WHERE id = ?`).run(profile.id);

      const nowIso = new Date().toISOString();
      raw.prepare(`
        INSERT INTO instagram_sources (
          id, profile_url, username, display_name, total_reels_discovered,
          is_monitoring_enabled, is_backfill_enabled, monitored_profile_id, created_at, updated_at
        ) VALUES ('src_zack', 'https://www.instagram.com/zackdfilms/', 'zackdfilms', '@zackdfilms', 54, 1, 0, ?, ?, ?)
      `).run(profile.id, nowIso, nowIso);
      raw.prepare(`UPDATE monitored_profiles SET linked_instagram_source_id = 'src_zack' WHERE id = ?`).run(profile.id);

      await Repository.upsertSourceAuthorization({
        sourceHandleOrUrl: 'zackdfilms',
        authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
        authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
        operatorIdentity: 'operator-admin',
        auditEvidence: 'Confirmed channel authorization',
      });

      // 1 legacy Nov FAILED job (no rights)
      raw.prepare(`
        INSERT INTO upload_jobs (
          id, original_reel_url, shortcode, reel_id, account_username,
          status, rights_confirmed, rights_status, retry_count, detected_at, created_at, updated_at
        ) VALUES ('job_leg', 'https://www.instagram.com/reel/LegFail01/', 'LegFail01', 'reel_leg1', 'zackdfilms', 'FAILED', 0, 'PENDING_RIGHTS_REVIEW', 0, '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z', '2026-11-20T00:00:00Z')
      `).run();

      // 2 PERMANENTLY_FAILED jobs with retry_count=3 and valid rights_evidence (must NOT inflate Retries Active!)
      for (let i = 1; i <= 2; i++) {
        raw.prepare(`
          INSERT INTO upload_jobs (
            id, original_reel_url, shortcode, reel_id, account_username,
            status, rights_confirmed, rights_status, rights_evidence, retry_count, max_retries, detected_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'zackdfilms', 'PERMANENTLY_FAILED', 1, 'RIGHTS_CONFIRMED', 'Explicit creator auth ref', 3, 3, ?, ?, ?)
        `).run(
          `job_pf_${i}`,
          `https://www.instagram.com/reel/PermFail${i}/`,
          `PermFail${i}`,
          `reel_pf_${i}`,
          nowIso,
          nowIso,
          nowIso
        );
      }

      // 2 queued RECEIVED jobs under active @zackdfilms auth
      for (let i = 1; i <= 2; i++) {
        raw.prepare(`
          INSERT INTO upload_jobs (
            id, original_reel_url, shortcode, reel_id, account_username,
            status, rights_confirmed, rights_status, resolved_provider, detected_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'zackdfilms', 'RECEIVED', 0, 'PENDING_RIGHTS_REVIEW', 'APIFY_MONITOR', ?, ?, ?)
        `).run(
          `job_rcv_${i}`,
          `https://www.instagram.com/reel/RcvItem${i}/`,
          `RcvItem${i}`,
          `reel_rcv_${i}`,
          nowIso,
          nowIso,
          nowIso
        );
      }

      // 4 unlinked master_reels (2 URL_EXPIRED, 2 PENDING) under active @zackdfilms auth
      for (let i = 1; i <= 4; i++) {
        const acq = i <= 2 ? 'URL_EXPIRED' : 'PENDING';
        raw.prepare(`
          INSERT INTO master_reels (
            id, source_username, shortcode, canonical_url, discovery_workflow,
            rights_status, rights_confirmed, acquisition_status, publishing_status, created_at, updated_at
          ) VALUES (?, 'zackdfilms', ?, ?, 'NEW_REEL_MONITOR', 'PENDING_RIGHTS_REVIEW', 0, ?, 'PENDING', ?, ?)
        `).run(
          `mr_cat_${i}`,
          `CatItem${i}`,
          `https://www.instagram.com/reel/CatItem${i}/`,
          acq,
          nowIso,
          nowIso
        );
      }

      // 1 master_reel with drive_file_id & URL_EXPIRED (e.g. synced YT publish) for OldVideosManagerService test
      raw.prepare(`
        INSERT INTO master_reels (
          id, source_username, shortcode, canonical_url, discovery_workflow,
          rights_status, rights_confirmed, acquisition_status, publishing_status, drive_file_id, youtube_video_id, created_at, updated_at
        ) VALUES ('mr_drv_1', 'zackdfilms', 'DrvPub01', 'https://www.instagram.com/reel/DrvPub01/', 'NEW_REEL_MONITOR', 'RIGHTS_CONFIRMED', 1, 'URL_EXPIRED', 'PUBLISHED', 'drv_file_99', 'yt_pub_99', ?, ?)
      `).run(nowIso, nowIso);

      const profiles = await Repository.getMonitoredProfiles();
      assert.strictEqual(profiles[0].reels_detected_count, 54, 'Linked Apify source discovery count (54) must override stale legacy 98');

      const overview = await UnifiedIngestionService.getOverview();
      assert.strictEqual(overview.stages.retrying, 0, 'PERMANENTLY_FAILED jobs must not count in Retries Active');
      assert.strictEqual(overview.failuresAndRetries.retryingCount, 0);
      assert.strictEqual(overview.rights.sourceAuthorizedBacklogCount, 4, '4 unlinked @zackdfilms master_reels must report as sourceAuthorizedBacklogCount');
      assert.strictEqual(overview.rights.legacyUnconfirmedJobsCount, 1, 'Only true legacy pre-11K upload_job counts in legacyUnconfirmedJobsCount');
      assert.strictEqual(overview.rights.waitingAuthorizationJobsCount, 0, 'Source-authorized RECEIVED jobs must not count as awaiting auth');

      const backlogJobs = overview.jobs.filter((j) => j.isCatalogBacklog);
      assert.strictEqual(backlogJobs.length, 4);
      for (const b of backlogJobs) {
        assert.strictEqual(b.sourceAuthorized, true);
        assert.notStrictEqual(b.stage, 'BLOCKED_OR_WAITING', 'Active-source catalog backlog must not render as BLOCKED_OR_WAITING');
        assert.strictEqual(b.publishingBlockers?.includes('Drive archive missing'), false, 'Active-source backlog must not show Drive archive missing blocker');
      }

      const oldSummary = await OldVideosManagerService.getDashboardSummary();
      assert.strictEqual(oldSummary.archivedCount, 1, 'Rows with drive_file_id must count as Drive Archived in OldVideos summary');
      console.log('  ✓ PASS: Backlog badges, retry scope, rights counts, profile count=54, and Drive archive count verified');
    }

    console.log('\n================================================================');
    console.log('PHASE 11L.10B SUITE: ALL CHECKS PASSED (100% OK)');
    console.log('================================================================\n');
  } finally {
    setD1Database(null);
    Repository.resetDemo();
  }
}

runTests().catch((err) => {
  console.error('\n❌ PHASE 11L.10B SUITE FAILED:', err);
  process.exit(1);
});
