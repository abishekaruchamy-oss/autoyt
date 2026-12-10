/**
 * tests/phase11l9-daily-target-switch.test.ts
 *
 * Offline verification suite for AutoShorts Phase 11L.9:
 * 1. Deterministic cron-aligned `buildScheduleForDailyTarget` (`1`, `2`, `3`, `4`, `5`, `6` Shorts/day).
 * 2. Unified daily quota resolution (`publishing_schedule_settings.daily_target` overrides stale
 *    `automation_settings.max_uploads_per_day`, syncs D1 via `/api/publishing/settings` & `/api/publishing-schedule`,
 *    eliminates false `2/2` readiness blocker, and honors `nowMinutes >= slotMinutes` for off-grid slots).
 * 3. `AutomaticPipelineService.bridgeNewMasterReelsToJobs` scales active queue cap to `Math.max(2, dailyTarget)`
 *    with fail-closed `rights_confirmed = false`.
 * 4. Sequential same-day 3-Short schedule progression (`11:00`, `16:30`, `22:00` IST) + 4th tick capped (`DAILY_CAP_REACHED`).
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';

import {
  CSRF_COOKIE_NAME,
  SESSION_COOKIE_NAME,
  createSessionToken,
} from '../src/lib/auth';
import { encryptToken } from '../src/lib/crypto';
import {
  buildScheduleForDailyTarget,
  getEffectiveDailyLimitFromSettings,
  isCronAlignedSlot,
} from '../src/lib/publishingSchedule';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import {
  DriveShortsSchedulerService,
  validatePublishingSchedule,
} from '../src/server/queue/DriveShortsSchedulerService';
import { GlobalPublishingGateService } from '../src/server/services/globalPublishingGateService';
import { AutomaticPipelineService } from '../src/server/services/automaticPipelineService';
import * as publishingSettingsRoute from '../src/app/api/publishing/settings/route';
import * as publishingScheduleAliasRoute from '../src/app/api/publishing-schedule/route';
import * as automationRoute from '../src/app/api/automation/route';
import * as healthRoute from '../src/app/api/health/route';

function setupFreshDb() {
  const raw = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  raw.exec(schema);
  const d1 = createSqliteD1Adapter(raw as any);
  Repository.resetDemo();
  setD1Database(d1);
  return { raw, d1 };
}

function makeAuthedRequest(url: string, method: string, body?: unknown): NextRequest {
  const { token, payload } = createSessionToken(3600);
  const parsedOrigin = new URL(url).origin;
  const headers: Record<string, string> = {
    Origin: parsedOrigin,
    Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${payload.csrf}`,
  };
  if (method !== 'GET') {
    headers['X-CSRF-Token'] = payload.csrf;
    headers['Content-Type'] = 'application/json';
  }
  return new NextRequest(url, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function istMs(dateStr: string, timeStr: string): number {
  return new Date(`${dateStr}T${timeStr}:00+05:30`).getTime();
}

async function seedConnectedEnvironment(dailyTarget: number, maxUploadsPerDay: number) {
  const nowMs = Date.now();
  await Repository.addMonitoredProfile('https://www.instagram.com/zackdfilms/', '@zackdfilms');
  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: encryptToken('drive-token-11l9'),
    encryptedRefreshToken: encryptToken('drive-refresh-11l9'),
    expiresAt: nowMs + 3600_000,
    email: 'ops@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: encryptToken('yt-token-11l9'),
    encryptedRefreshToken: encryptToken('yt-refresh-11l9'),
    expiresAt: nowMs + 3600_000,
    email: 'yt@example.com',
    channelId: 'UC_TEST_11L9',
    channelTitle: 'AutoShorts Test',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
  });

  const built = buildScheduleForDailyTarget(dailyTarget);
  await Repository.updatePublishingScheduleSettings({
    is_enabled: true,
    daily_target: built.daily_target,
    slots: built.slots,
    min_interval_hours: built.min_interval_hours,
    weekly_target: built.weekly_target,
    timezone: 'Asia/Kolkata',
    apply_to_historical: false,
    apply_to_new: true,
  });

  // Explicitly set `automation_settings.max_uploads_per_day` after schedule write when testing split-brain resilience
  await Repository.updateAutomationSettings({
    is_enabled: true,
    polling_interval_minutes: 30,
    max_uploads_per_day: maxUploadsPerDay,
    default_visibility: 'public',
    drive_folder_id: 'drv_folder_11l9',
    drive_folder_name: 'Instagram Reels Backup',
  });
}

async function runTests() {
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';
  process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret-11l9';
  process.env.AUTH_SECRET = 'test-auth-secret-11l9';
  process.env.ADMIN_ACCESS_KEY = 'test-admin-key-11l9';
  process.env.ADMIN_SESSION_SECRET = 'test-admin-session-secret-11l9';
  process.env.ADMIN_USERNAME = 'admin';
  process.env.ADMIN_PASSWORD_HASH = 'unused-in-token-tests';
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_SCHEDULED_POLLING;
  delete process.env.DISABLE_AUTOMATIC_UPLOADS;
  delete process.env.ENVIRONMENT;

  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11L.9 — DAILY TARGET SWITCHING VERIFICATION');
  console.log('================================================================\n');

  try {
    // -------------------------------------------------------------------------
    // Test 1: Deterministic schedule builder presets (`1`, `2`, `3`, `4`, `5`, `6`)
    // -------------------------------------------------------------------------
    console.log('[Test 1] buildScheduleForDailyTarget presets & cron alignment...');
    {
      const s1 = buildScheduleForDailyTarget(1);
      assert.deepStrictEqual(s1.slots, ['18:00']);
      assert.strictEqual(s1.min_interval_hours, 12);
      assert.strictEqual(s1.weekly_target, 7);
      assert.strictEqual(validatePublishingSchedule(s1.slots, s1.min_interval_hours).valid, true);

      const s2 = buildScheduleForDailyTarget(2);
      assert.deepStrictEqual(s2.slots, ['12:00', '18:30']);
      assert.strictEqual(s2.min_interval_hours, 6);
      assert.strictEqual(s2.weekly_target, 14);
      assert.strictEqual(validatePublishingSchedule(s2.slots, s2.min_interval_hours).valid, true);

      const s3 = buildScheduleForDailyTarget(3);
      assert.deepStrictEqual(s3.slots, ['11:00', '16:30', '22:00']);
      assert.strictEqual(s3.min_interval_hours, 4);
      assert.strictEqual(s3.weekly_target, 21);
      assert.strictEqual(validatePublishingSchedule(s3.slots, s3.min_interval_hours).valid, true);

      const s4 = buildScheduleForDailyTarget(4);
      assert.deepStrictEqual(s4.slots, ['10:00', '14:00', '18:00', '22:00']);
      assert.strictEqual(s4.min_interval_hours, 3);
      assert.strictEqual(s4.weekly_target, 28);
      assert.strictEqual(validatePublishingSchedule(s4.slots, s4.min_interval_hours).valid, true);

      for (const n of [5, 6]) {
        const sn = buildScheduleForDailyTarget(n);
        assert.strictEqual(sn.slots.length, n, `Expected ${n} generated slots`);
        assert.strictEqual(validatePublishingSchedule(sn.slots, sn.min_interval_hours).valid, true);
        assert.ok(sn.min_interval_hours >= 1, `Expected min_interval_hours >= 1 for ${n}/day`);
        for (const slot of sn.slots) {
          assert.strictEqual(isCronAlignedSlot(slot), true, `Expected cron-aligned slot for ${slot}`);
        }
      }

      assert.strictEqual(isCronAlignedSlot('11:00'), true);
      assert.strictEqual(isCronAlignedSlot('16:30'), true);
      assert.strictEqual(isCronAlignedSlot('11:15'), false);
      console.log('  ✓ PASS: Presets 1-6 verified with cron alignment & validation');
    }

    // -------------------------------------------------------------------------
    // Test 2: Unified quota overrides stale `max_uploads_per_day = 2` & syncs API
    // -------------------------------------------------------------------------
    console.log('[Test 2] Quota unification, API sync, and off-grid nowMinutes >= slotMinutes...');
    {
      const { raw } = setupFreshDb();
      // Simulate split-brain in D1: daily_target=3 while legacy max_uploads_per_day=2
      await seedConnectedEnvironment(3, 2);

      const todayUtcPrefix = new Date().toISOString().slice(0, 10);
      const istCtx = DriveShortsSchedulerService.getIstContext(Date.now());
      const todayIst = istCtx.istDate;

      // Seed 2 completed uploads today (same UTC day, >=16h before 22:00 IST so min_interval_hours=4 passes)
      for (let i = 1; i <= 2; i++) {
        const utcIso = `${todayUtcPrefix}T00:0${i}:00.000Z`;
        raw.prepare(`
          INSERT INTO upload_jobs (
            id, original_reel_url, shortcode, reel_id, account_username,
            status, rights_confirmed, rights_status, youtube_video_id, detected_at, completed_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'COMPLETED', 1, 'OWNER_CONFIRMED', ?, ?, ?, ?, ?)
        `).run(
          `job_done_${i}`,
          `https://www.instagram.com/reel/ScDone${i}/`,
          `ScDone${i}`,
          `reel_done_${i}`,
          'zackdfilms',
          `yt_done_${i}`,
          utcIso,
          utcIso,
          utcIso,
          utcIso
        );
      }

      await Repository.incrementDailyPublishingQuota(todayIst, 1, `yt_done_1`, 14, {
        shortcode: 'ScDone1',
        source: 'DRIVE_SCHEDULER',
        nowMs: istMs(todayIst, '11:00'),
      });
      await Repository.incrementDailyPublishingQuota(todayIst, 1, `yt_done_2`, 14, {
        shortcode: 'ScDone2',
        source: 'DRIVE_SCHEDULER',
        nowMs: istMs(todayIst, '16:30'),
      });

      const readiness = await Repository.evaluateExecutionReadiness();
      assert.strictEqual(readiness.daily_upload_limit, 3, 'Readiness daily_upload_limit must reflect daily_target=3');
      assert.strictEqual(readiness.daily_uploads_used, 2);
      assert.strictEqual(
        readiness.blocking_reasons.some((r) => r.includes('Daily upload limit reached')),
        false,
        `Unexpected 2/2 daily cap block: ${readiness.blocking_reasons.join('; ')}`
      );
      assert.strictEqual(readiness.ready_for_live_upload, true);

      // Gate at 22:00 IST must permit the 3rd slot despite stale automation.max_uploads_per_day=2
      const gateAtSlot3 = await GlobalPublishingGateService.evaluatePublishGate({
        nowMs: istMs(todayIst, '22:00'),
      });
      assert.strictEqual(gateAtSlot3.allowed, true, `Expected gate ALLOWED at 22:00 IST, got ${gateAtSlot3.code}: ${gateAtSlot3.reason}`);
      assert.strictEqual(gateAtSlot3.dailyLimit, 3);
      assert.strictEqual(gateAtSlot3.currentDueSlot, '22:00');

      // Non-:00/:30 custom slot check: 22:15 runs cleanly on 22:30 cron tick (nowMinutes >= slotMinutes)
      const offGridEval = DriveShortsSchedulerService.evaluateSlotDue(
        istMs(todayIst, '22:30'),
        2,
        {
          is_enabled: true,
          daily_target: 3,
          slots: ['11:15', '16:45', '22:15'],
          timezone: 'Asia/Kolkata',
        }
      );
      assert.strictEqual(offGridEval.isDue, true);
      assert.strictEqual(offGridEval.currentDueSlot, '22:15');

      // Saving daily_target=4 via POST /api/publishing/settings syncs automation_settings.max_uploads_per_day & health/automation APIs
      const saveRes = await publishingSettingsRoute.POST(
        makeAuthedRequest('https://localhost/api/publishing/settings', 'POST', {
          daily_target: 4,
        })
      );
      assert.strictEqual(saveRes.status, 200);
      const saveJson = (await saveRes.json()) as any;
      assert.strictEqual(saveJson.settings.daily_target, 4);
      assert.deepStrictEqual(saveJson.settings.slots, ['10:00', '14:00', '18:00', '22:00']);
      assert.strictEqual(saveJson.settings.min_interval_hours, 3);
      assert.strictEqual(saveJson.readiness.daily_upload_limit, 4);

      const syncedAutomation = await Repository.getAutomationSettings();
      assert.strictEqual(syncedAutomation.max_uploads_per_day, 4, 'max_uploads_per_day must sync to 4 in D1');

      const aliasGetRes = await publishingScheduleAliasRoute.GET(
        makeAuthedRequest('https://localhost/api/publishing-schedule', 'GET')
      );
      assert.strictEqual(aliasGetRes.status, 200);
      const aliasGetJson = (await aliasGetRes.json()) as any;
      assert.strictEqual(aliasGetJson.settings.daily_target, 4);

      const autoGetRes = await automationRoute.GET(
        makeAuthedRequest('https://localhost/api/automation', 'GET')
      );
      assert.strictEqual(autoGetRes.status, 200);
      const autoGetJson = (await autoGetRes.json()) as any;
      assert.strictEqual(autoGetJson.effective_daily_limit, 4);
      assert.strictEqual(autoGetJson.readiness.daily_upload_limit, 4);
      assert.strictEqual(autoGetJson.automation.max_uploads_per_day, 4);

      const healthRes = await healthRoute.GET();
      assert.strictEqual(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as any;
      assert.strictEqual(healthJson.automation.dailyTarget, 4);
      assert.strictEqual(healthJson.publishing.dailyTarget, 4);

      // Explicit mismatched slots must still be rejected cleanly (HTTP 400)
      const mismatchRes = await publishingSettingsRoute.POST(
        makeAuthedRequest('https://localhost/api/publishing/settings', 'POST', {
          daily_target: 3,
          slots: ['12:00', '18:30'],
        })
      );
      assert.strictEqual(mismatchRes.status, 400);

      assert.strictEqual(
        getEffectiveDailyLimitFromSettings({ is_enabled: false, daily_target: 3 }, { max_uploads_per_day: 2 }),
        2
      );
      console.log('  ✓ PASS: Split-brain 2/2 fixed, API sync & endpoints verified');
    }

    // -------------------------------------------------------------------------
    // Test 3: bridgeNewMasterReelsToJobs scales queue capacity to Math.max(2, dailyTarget)
    // -------------------------------------------------------------------------
    console.log('[Test 3] bridgeNewMasterReelsToJobs queue capacity scaling...');
    {
      const { raw } = setupFreshDb();
      await seedConnectedEnvironment(3, 3);
      await Repository.upsertSourceAuthorization({
        sourceHandleOrUrl: 'zackdfilms',
        authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
        authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
        operatorIdentity: 'operator-admin',
        auditEvidence: 'Test scoped authorization for Phase 11L.9',
        expiresAt: '2028-01-01T00:00:00.000Z',
      });

      for (let i = 1; i <= 4; i++) {
        const ts = new Date(Date.now() - i * 60_000).toISOString();
        raw.prepare(`
          INSERT INTO master_reels (
            id, source_username, shortcode, canonical_url,
            caption, discovery_workflow, rights_status, rights_confirmed,
            acquisition_status, publishing_status, original_published_at, created_at, updated_at
          ) VALUES (?, 'zackdfilms', ?, ?, ?, 'NEW_REEL_MONITOR', 'PENDING_RIGHTS_REVIEW', 0, 'PENDING', 'PENDING', ?, ?, ?)
        `).run(
          `mreel_11l9_${i}`,
          `ScBridge${i}`,
          `https://www.instagram.com/reel/ScBridge${i}/`,
          `Caption ${i}`,
          ts,
          ts,
          ts
        );
      }

      const futureDate = '2027-06-15';
      const bridgeRes3 = await AutomaticPipelineService.bridgeNewMasterReelsToJobs({
        nowMs: istMs(futureDate, '09:00'),
      });
      assert.strictEqual(bridgeRes3.bridgedCount, 3, `Expected 3 bridged jobs for daily_target=3, got ${bridgeRes3.bridgedCount}`);

      const jobsAfter3 = await Repository.getUploadJobs();
      assert.strictEqual(jobsAfter3.length, 3);
      for (const job of jobsAfter3) {
        assert.strictEqual(job.rights_confirmed, false, 'Fail-closed rights_confirmed must remain false on bridged jobs');
      }

      // Increasing target to 4 unlocks bridging the 4th pending reel
      await Repository.updatePublishingScheduleSettings({
        ...buildScheduleForDailyTarget(4),
        is_enabled: true,
      });
      const bridgeRes4 = await AutomaticPipelineService.bridgeNewMasterReelsToJobs({
        nowMs: istMs(futureDate, '09:30'),
      });
      assert.strictEqual(bridgeRes4.bridgedCount, 1, 'Expected 4th reel to bridge once daily_target=4');
      console.log('  ✓ PASS: Bridging queue scales cleanly for 3/day and 4/day with fail-closed rights');
    }

    // -------------------------------------------------------------------------
    // Test 4: Sequential 3-Short same-day schedule (11:00, 16:30, 22:00 IST)
    // -------------------------------------------------------------------------
    console.log('[Test 4] Sequential 3-Short same-day progression (11:00, 16:30, 22:00 IST)...');
    {
      setupFreshDb();
      await seedConnectedEnvironment(3, 3);
      const testDay = '2027-07-01';

      // Before slot 1 (10:30 IST) -> BEFORE_FIRST_SLOT
      const gBefore = await GlobalPublishingGateService.evaluatePublishGate({
        nowMs: istMs(testDay, '10:30'),
      });
      assert.strictEqual(gBefore.allowed, false);
      assert.strictEqual(gBefore.code, 'BEFORE_FIRST_SLOT');

      // Slot 1 (11:00 IST) -> ALLOWED + record publish 1/3
      const g1 = await GlobalPublishingGateService.evaluatePublishGate({
        nowMs: istMs(testDay, '11:00'),
      });
      assert.strictEqual(g1.allowed, true);
      assert.strictEqual(g1.currentDueSlot, '11:00');
      await GlobalPublishingGateService.recordConfirmedGlobalPublish({
        nowMs: istMs(testDay, '11:02'),
        dailyLimit: 3,
        youtubeVideoId: 'yt_day_1',
        shortcode: 'ScDay1',
        source: 'DRIVE_SCHEDULER',
        slotIndex: 0,
      });

      // Between Slot 1 & 2 (14:00 IST) -> WAITING_FOR_NEXT_SLOT
      const gMid = await GlobalPublishingGateService.evaluatePublishGate({
        nowMs: istMs(testDay, '14:00'),
      });
      assert.strictEqual(gMid.allowed, false);
      assert.strictEqual(gMid.code, 'WAITING_FOR_NEXT_SLOT');

      // Slot 2 (16:30 IST, 5h28m elapsed >= 4h min_interval) -> ALLOWED + record publish 2/3
      const g2 = await GlobalPublishingGateService.evaluatePublishGate({
        nowMs: istMs(testDay, '16:30'),
      });
      assert.strictEqual(g2.allowed, true);
      assert.strictEqual(g2.currentDueSlot, '16:30');
      await GlobalPublishingGateService.recordConfirmedGlobalPublish({
        nowMs: istMs(testDay, '16:32'),
        dailyLimit: 3,
        youtubeVideoId: 'yt_day_2',
        shortcode: 'ScDay2',
        source: 'DRIVE_SCHEDULER',
        slotIndex: 1,
      });

      // Slot 3 (22:00 IST, 5h28m elapsed >= 4h min_interval) -> ALLOWED + record publish 3/3
      const g3 = await GlobalPublishingGateService.evaluatePublishGate({
        nowMs: istMs(testDay, '22:00'),
      });
      assert.strictEqual(g3.allowed, true);
      assert.strictEqual(g3.currentDueSlot, '22:00');
      await GlobalPublishingGateService.recordConfirmedGlobalPublish({
        nowMs: istMs(testDay, '22:02'),
        dailyLimit: 3,
        youtubeVideoId: 'yt_day_3',
        shortcode: 'ScDay3',
        source: 'DRIVE_SCHEDULER',
        slotIndex: 2,
      });

      // 4th attempt at 22:30 IST -> DAILY_CAP_REACHED
      const g4 = await GlobalPublishingGateService.evaluatePublishGate({
        nowMs: istMs(testDay, '22:30'),
      });
      assert.strictEqual(g4.allowed, false);
      assert.strictEqual(g4.code, 'DAILY_CAP_REACHED');
      assert.strictEqual(g4.publishedToday, 3);
      assert.strictEqual(g4.dailyLimit, 3);
      console.log('  ✓ PASS: Full 3-Short IST cycle executed and 4th attempt capped at 3/3');
    }

    console.log('\n================================================================');
    console.log('PHASE 11L.9 SUITE: ALL CHECKS PASSED (100% OK)');
    console.log('================================================================\n');
  } finally {
    setD1Database(null);
    Repository.resetDemo();
  }
}

runTests().catch((err) => {
  console.error('\n❌ PHASE 11L.9 SUITE FAILED:', err);
  process.exit(1);
});
