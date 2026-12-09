/**
 * tests/phase11l8a-ui-accuracy.test.ts
 *
 * Offline unit tests for AutoShorts Phase 11L.8A:
 * 1. Auto-clearing stale Google OAuth monitoring failure alerts when tokens are valid or newer.
 * 2. Active monitored profile reconciliation & Last Polled derivation from `instagram_sources`.
 * 3. Chronological Asia/Kolkata daily slot statuses (morning, mid-day, post-Slot-2, completed).
 * 4. Consistent 3-decimal Apify USD spend formatting + Node 22 GitHub Actions workflow check.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import {
  getGoogleOAuthHealthSummary,
  reconcileStaleOAuthMonitorCheck,
} from '../src/server/services/googleAuthService';
import { DriveShortsSchedulerService } from '../src/server/queue/DriveShortsSchedulerService';
import { UnifiedIngestionService } from '../src/server/ingestion/unifiedIngestion';
import { encryptToken } from '../src/lib/crypto';
import { formatApifyUsd } from '../src/lib/utils';
import { GoogleOAuthServiceHealth } from '../src/types';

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
  process.env.GOOGLE_CLIENT_ID = 'test-client-id';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret';
  process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret-1234567890';
  process.env.GOOGLE_OAUTH_CONSENT_MODE = 'testing';
  delete process.env.ENVIRONMENT;
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_SCHEDULED_POLLING;
  delete process.env.POLLING_INTERVAL_MINUTES;

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.strictEqual(cond, true, `FAILED: ${label}`);
    passed++;
    console.log(`  ✓ PASS: ${label}`);
  };

  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11L.8A — CI & UI ACCURACY VERIFICATION SUITE');
  console.log('================================================================\n');

  // ---------------------------------------------------------------------------
  // 1. OAuth monitoring alert auto-clearing
  // ---------------------------------------------------------------------------
  console.log('[Test 1] OAuth alert banner auto-clearing...');
  {
    const { d1 } = setupFreshDb();
    const baseNow = Date.parse('2026-12-09T09:00:00.000Z');
    const grantIso = new Date(baseNow - 24 * 60 * 60 * 1000).toISOString();
    const staleAlertIso = new Date(baseNow - 6 * 60 * 60 * 1000).toISOString();

    await Repository.saveGoogleServiceCredentials({
      service: 'drive',
      encryptedAccessToken: encryptToken('valid-drive-token'),
      encryptedRefreshToken: encryptToken('valid-drive-refresh'),
      expiresAt: baseNow + 3600_000,
      email: 'drive@test.local',
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    await Repository.saveGoogleServiceCredentials({
      service: 'youtube',
      encryptedAccessToken: encryptToken('valid-yt-token'),
      encryptedRefreshToken: encryptToken('valid-yt-refresh'),
      expiresAt: baseNow + 3600_000,
      email: 'yt@test.local',
      channelId: 'UC_TEST_8A',
      channelTitle: 'Test Channel',
      scope: 'https://www.googleapis.com/auth/youtube.upload',
    });

    await d1
      .prepare(
        `INSERT INTO activity_logs (id, event_type, message, account_username, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .bind(
        'log_stale_oauth_fail',
        'OAUTH_MONITOR_FAILED',
        'Google Drive/YouTube OAuth token expired or revoked; reauthorization required.',
        null,
        null,
        staleAlertIso
      )
      .run();

    // Update google_service_credentials and SETTINGS_UPDATED grant timestamps to grantIso (older than alert)
    await d1
      .prepare(`UPDATE google_service_credentials SET created_at = ?, updated_at = ?`)
      .bind(grantIso, grantIso)
      .run();
    await d1
      .prepare(`UPDATE activity_logs SET created_at = ? WHERE event_type = 'SETTINGS_UPDATED'`)
      .bind(grantIso)
      .run();

    const clearedByValidTokens = await getGoogleOAuthHealthSummary({ nowMs: baseNow });
    check(
      clearedByValidTokens.lastMonitorCheck?.ok === true &&
        clearedByValidTokens.lastMonitorCheck?.error === null,
      'Expired/revoked OAuth monitor alert clears when both Drive & YouTube hold connected non-expired tokens'
    );

    // Non-expired upstream timeout stays flagged while credentials are older, then clears once refreshed newer than alert
    await d1
      .prepare(`UPDATE activity_logs SET message = ? WHERE id = ?`)
      .bind('Simulated upstream OAuth timeout', 'log_stale_oauth_fail')
      .run();

    const stillFlaggedOldCreds = await getGoogleOAuthHealthSummary({ nowMs: baseNow });
    check(
      stillFlaggedOldCreds.lastMonitorCheck?.ok === false,
      'Recent non-expiry OAuth monitor error stays visible while credentials predate alert'
    );

    const newerIso = new Date(baseNow - 60_000).toISOString();
    await d1
      .prepare(`UPDATE google_service_credentials SET updated_at = ?`)
      .bind(newerIso)
      .run();
    const clearedByNewerRefresh = await getGoogleOAuthHealthSummary({ nowMs: baseNow });
    check(
      clearedByNewerRefresh.lastMonitorCheck?.ok === true,
      'OAuth monitor alert clears once both Drive & YouTube refresh timestamps are newer than alert'
    );

    // Direct helper test: missing refresh token keeps alert active
    const mockDrive: GoogleOAuthServiceHealth = {
      ...clearedByNewerRefresh.drive,
      hasRefreshToken: false,
    };
    const preserved = reconcileStaleOAuthMonitorCheck(
      mockDrive,
      clearedByNewerRefresh.youtube,
      { checkedAt: staleAlertIso, ok: false, error: 'Token expired' }
    );
    check(preserved?.ok === false, 'reconcileStaleOAuthMonitorCheck preserves alert when refresh token is missing');
  }

  // ---------------------------------------------------------------------------
  // 2. Active monitored profile & Last Polled derivation from instagram_sources
  // ---------------------------------------------------------------------------
  console.log('\n[Test 2] Active monitored profile & Last Polled derivation...');
  {
    const { d1 } = setupFreshDb();
    await Repository.updateAutomationSettings({
      is_enabled: true,
      max_uploads_per_day: 2,
      default_visibility: 'public',
    });
    const prof = await Repository.addMonitoredProfile('https://www.instagram.com/zackdfilms/', 'zackdfilms');
    await Repository.setActiveMonitoredProfile(prof.id);

    // Simulate legacy native HTML restriction on monitored_profiles while linked instagram_sources is active & polling
    await Repository.updateMonitoredProfile(prof.id, {
      status: 'RESTRICTED',
      status_reason: 'Instagram returned login wall on native HTML probe.',
      provider_access_status: 'LOGIN_GATED',
      last_provider_error: 'LOGIN_GATED',
      reels_detected_count: 0,
      last_successful_check_at: null,
    });

    const nowIso = new Date().toISOString();
    await Repository.addApifyAccount({
      id: 'apify_8a_test',
      account_name: 'Apify Test',
      encrypted_api_token: encryptToken('apify_test_tok_1234'),
      user_id: 'usr_1',
      username: 'tfilm-apify',
      plan_type: 'FREE',
      monthly_budget_usd: 5.0,
      current_month_usage_usd: 0,
      is_default: true,
      is_active: true,
      connection_status: 'CONNECTED',
      created_at: nowIso,
      updated_at: nowIso,
    });
    const accounts = await Repository.listApifyAccounts();

    await d1
      .prepare(
        `INSERT INTO instagram_sources (
          id, profile_url, username, display_name, assigned_apify_account_id,
          scraper_actor_id, monitoring_frequency_hours, max_batch_size,
          is_monitoring_enabled, is_backfill_enabled, total_reels_discovered,
          last_monitored_at, last_attempted_at, last_successful_at, consecutive_failures,
          monitored_profile_id, account_privacy, provider_access_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .bind(
        'src_zack_8a',
        'https://www.instagram.com/zackdfilms/',
        'zackdfilms',
        'zackdfilms',
        accounts[0].id,
        'apify/instagram-scraper',
        6,
        50,
        1,
        0,
        8,
        '2026-12-09T05:30:10.000Z',
        '2026-12-09T05:30:10.000Z',
        '2026-12-09T05:32:00.000Z',
        0,
        prof.id,
        'PUBLIC',
        'APIFY_FALLBACK_ACTIVE',
        '2026-12-08T16:00:00.000Z',
        '2026-12-09T05:32:00.000Z'
      )
      .run();
    await d1
      .prepare(
        `UPDATE monitored_profiles
         SET last_checked_at = ?, last_attempted_check_at = ?
         WHERE id = ?`
      )
      .bind('2026-12-09T04:00:00.000Z', '2026-12-09T04:00:00.000Z', prof.id)
      .run();
    await Repository.updateMonitoredProfile(prof.id, {
      linked_instagram_source_id: 'src_zack_8a',
    });

    const metrics = await Repository.getDashboardMetrics();
    const profiles = await Repository.getMonitoredProfiles();
    const overview = await UnifiedIngestionService.getOverview();

    check(
      profiles[0]?.status === 'ACTIVE' &&
        profiles[0]?.provider_access_status === 'APIFY_FALLBACK_ACTIVE' &&
        profiles[0]?.reels_detected_count === 8 &&
        profiles[0]?.last_successful_check_at === '2026-12-09T05:32:00.000Z',
      'Reconciles Apify-active linked instagram_sources onto MonitoredProfile without LOGIN_GATED contradiction'
    );
    check(
      metrics.active_accounts_count === 1 &&
        metrics.total_accounts === 1 &&
        metrics.automation.last_successful_check === '2026-12-09T05:32:00.000Z' &&
        metrics.active_account?.last_synced_at === '2026-12-09T05:32:00.000Z',
      'Dashboard active_accounts_count=1 and Last Polled reflects instagram_sources timestamp'
    );
    check(
      overview.sources.profileMonitoring.activeProfiles === 1 &&
        overview.sources.profileMonitoring.totalReelsDiscovered === 8,
      'UnifiedIngestion overview shows 1 active profile and 8 discovered reels without double-counting'
    );

    // When monitoring is disabled on instagram_sources, profile must NOT count as active
    await Repository.updateInstagramSource('src_zack_8a', { is_monitoring_enabled: false });
    const pausedMetrics = await Repository.getDashboardMetrics();
    check(
      pausedMetrics.active_accounts_count === 0,
      'Paused instagram_sources (is_monitoring_enabled=0) yields active_accounts_count=0'
    );
  }

  // ---------------------------------------------------------------------------
  // 3. Asia/Kolkata Daily Slot Status Logic
  // ---------------------------------------------------------------------------
  console.log('\n[Test 3] Asia/Kolkata daily slot status display logic...');
  {
    const slots = ['12:00', '18:30'];
    const morning = DriveShortsSchedulerService.computeDailySlotStatuses(slots, 0, 9 * 60);
    check(
      morning[0].status === 'WAITING' && morning[1].status === 'WAITING',
      '09:00 IST with 0 published -> [WAITING, WAITING]'
    );

    const midDayBefore = DriveShortsSchedulerService.computeDailySlotStatuses(slots, 0, 12 * 60 + 30);
    check(
      midDayBefore[0].status === 'PENDING' && midDayBefore[1].status === 'WAITING',
      '12:30 IST with 0 published -> [PENDING, WAITING]'
    );

    const midDayAfterOne = DriveShortsSchedulerService.computeDailySlotStatuses(slots, 1, 14 * 60 + 5);
    check(
      midDayAfterOne[0].status === 'PUBLISHED' && midDayAfterOne[1].status === 'WAITING',
      '14:05 IST with 1 published -> [PUBLISHED, WAITING]'
    );

    const postSlot2Early = DriveShortsSchedulerService.computeDailySlotStatuses(slots, 0, 19 * 60);
    check(
      postSlot2Early[0].status === 'OVERDUE' && postSlot2Early[1].status === 'PENDING',
      '19:00 IST with 0 published -> [OVERDUE, PENDING] (never PENDING before OVERDUE)'
    );

    const postSlot2Late = DriveShortsSchedulerService.computeDailySlotStatuses(slots, 0, 21 * 60 + 30);
    check(
      postSlot2Late[0].status === 'OVERDUE' && postSlot2Late[1].status === 'OVERDUE',
      '21:30 IST with 0 published -> [OVERDUE, OVERDUE]'
    );

    const allDone = DriveShortsSchedulerService.computeDailySlotStatuses(slots, 2, 21 * 60 + 30);
    check(
      allDone[0].status === 'PUBLISHED' && allDone[1].status === 'PUBLISHED',
      '21:30 IST with 2 published -> [PUBLISHED, PUBLISHED]'
    );
  }

  // ---------------------------------------------------------------------------
  // 4. Apify USD Formatting & Node 22 CI Check
  // ---------------------------------------------------------------------------
  console.log('\n[Test 4] Consistent Apify USD formatting & Node 22 GitHub Actions workflow...');
  {
    check(formatApifyUsd(0) === '$0.000', 'formatApifyUsd(0) -> $0.000');
    check(formatApifyUsd(0.025) === '$0.025', 'formatApifyUsd(0.025) -> $0.025');
    check(formatApifyUsd(0.05) === '$0.050', 'formatApifyUsd(0.05) -> $0.050');
    check(formatApifyUsd(5 - 0.05) === '$4.950', 'formatApifyUsd(4.95) -> $4.950');

    const wfRaw = fs.readFileSync(
      path.join(__dirname, '..', '.github', 'workflows', 'remote-verify.yml'),
      'utf8'
    );
    check(
      wfRaw.includes('node-version: 22') && !wfRaw.includes('node-version: 20'),
      '.github/workflows/remote-verify.yml targets Node.js 22'
    );
  }

  console.log(`\n🎉 ALL PHASE 11L.8A CHECKS PASSED (${passed} assertions).`);
}

runTests().catch((err) => {
  console.error('Phase 11L.8A test suite failed:', err);
  process.exit(1);
});
