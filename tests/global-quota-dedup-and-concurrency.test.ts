/**
 * tests/global-quota-dedup-and-concurrency.test.ts
 *
 * Adversarial verification suite for GlobalPublishingGateService & Cross-Pipeline Safety:
 * 1. Global quota double-counting audit across all 5 quota/record tables + upload_registry
 *    using canonical shortcode, reel_id, youtube_video_id, drive_file_id, and job_id equivalence.
 * 2. Idempotent & concurrency-safe recordConfirmedGlobalPublish under parallel Promise.all races.
 * 3. Cross-pipeline concurrent Reel claim lock (only one pipeline can claim & upload a given shortcode).
 * 4. Strict Production enforcement blocking forceSlot, sandbox, and mock bypasses across API + services.
 * 5. Retry reconciliation & AMBIGUOUS_UPLOAD blind-reupload prevention + zero quota consumption on failure.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';
import { Repository } from '../src/server/db/repository';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { BackfillRepository } from '../src/server/backfill/BackfillRepository';
import { InstagramBackfillService } from '../src/server/backfill/InstagramBackfillService';
import { DriveShortsSchedulerService } from '../src/server/queue/DriveShortsSchedulerService';
import { OldVideosManagerService } from '../src/server/services/oldVideosManagerService';
import { SequentialSchedulerService } from '../src/server/queue/SequentialSchedulerService';
import { BulkQueueService } from '../src/server/queue/BulkQueueService';
import { PipelineService } from '../src/server/services/pipelineService';
import { GlobalPublishingGateService } from '../src/server/services/globalPublishingGateService';
import { GlobalDuplicatePreventionService } from '../src/server/services/globalDuplicatePreventionService';
import { encryptToken } from '../src/lib/crypto';
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
} from '../src/lib/auth';
import * as driveTickRoute from '../src/app/api/drive-queue/tick/route';
import * as oldPublishRoute from '../src/app/api/old-videos/publish-next/route';
import * as submitReelRoute from '../src/app/api/reels/submit/route';
import * as syncNowRoute from '../src/app/api/automation/sync-now/route';
import * as bulkSubmitRoute from '../src/app/api/reels/bulk/submit/route';
import * as bulkProcessRoute from '../src/app/api/reels/bulk/process-next/route';

function istMs(istDateStr: string, istTimeStr: string): number {
  const [y, m, d] = istDateStr.split('-').map(Number);
  const [hh, mm] = istTimeStr.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm, 0, 0) - (5 * 60 + 30) * 60 * 1000;
}

function makeAuthedReq(url: string, body: Record<string, unknown>): NextRequest {
  process.env.ADMIN_ACCESS_KEY = process.env.ADMIN_ACCESS_KEY || 'audit-gate-admin-key-2026';
  process.env.ADMIN_SESSION_SECRET =
    process.env.ADMIN_SESSION_SECRET || 'audit-gate-session-secret-32chars';
  const session = createSessionToken();
  return new NextRequest(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(session.payload.csrf)}`,
      [CSRF_HEADER_NAME]: session.payload.csrf,
      Origin: new URL(url).origin,
      'Sec-Fetch-Site': 'same-origin',
    },
    body: JSON.stringify(body),
  });
}

function createFullSchemaD1() {
  const rawDb = new DatabaseSync(':memory:');
  const baseSchema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  const mig15 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0015_configurable_publishing_and_global_registry.sql'),
    'utf8'
  );
  const mig16 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0016_enforce_backfill_daily_limit_2.sql'),
    'utf8'
  );
  rawDb.exec(baseSchema);
  rawDb.exec(mig15);
  rawDb.exec(mig16);
  return { rawDb, d1: createSqliteD1Adapter(rawDb) };
}

async function seedAuthAndRights() {
  await Repository.saveRightsDeclaration({
    operatorIdentity: 'audit-operator',
    policyVersion: '1.0.0',
    status: 'ACTIVE',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: encryptToken('audit_drive_tok'),
    encryptedRefreshToken: encryptToken('audit_drive_ref'),
    expiresAt: Date.now() + 3600_000,
    email: 'drive-audit@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: encryptToken('audit_yt_tok'),
    encryptedRefreshToken: encryptToken('audit_yt_ref'),
    expiresAt: Date.now() + 3600_000,
    email: 'yt-audit@example.com',
    channelId: 'UC_AUDIT_CHANNEL',
    channelTitle: 'Audit Channel',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
  });
}

async function runAuditSuite() {
  console.log('================================================================');
  console.log('AUTOSHORTS GLOBAL QUOTA DEDUPLICATION & CONCURRENCY AUDIT');
  console.log('================================================================\n');

  const origEnv = process.env.ENVIRONMENT;
  const origProdMode = process.env.AUTOSHORTS_PRODUCTION_MODE;
  const origNodeEnv = process.env.NODE_ENV;
  const origFetch = globalThis.fetch;

  try {
    // =========================================================================
    // TEST 1: Overlapping Representations Across All 5 Tables -> Count Once
    // =========================================================================
    console.log('[Test 1] Overlapping Reel across all 5 tables + partial cross-table ID bridges...');
    const { d1 } = createFullSchemaD1();
    Repository.resetDemo();
    Repository.setD1Database(d1);

    const day = '2027-03-10';
    const ts12 = new Date(istMs(day, '12:00')).toISOString();

    await d1.prepare(`INSERT INTO ig_backfill_profiles (id, profile_url, username, authorization_status) VALUES ('prof_audit_1', 'https://instagram.com/audit1/', 'audit1', 'AUTHORIZED')`).run();
    await d1.prepare(`INSERT INTO ig_backfill_checkpoints (profile_id, total_inventory_count, last_completed_position) VALUES ('prof_audit_1', 2, 1)`).run();

    // Reel 1 represented simultaneously in ALL applicable tables
    await Repository.addDriveQueueItem({
      id: 'dq_overlap_1',
      drive_file_id: 'drv_overlap_1',
      drive_filename: 'reel_Overlap01.mp4',
      drive_created_time: '2027-03-01T00:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 512,
      position: 1,
      queue_status: 'PUBLISHED',
      retry_count: 0,
      max_retries: 3,
      discovered_at: ts12,
      created_at: ts12,
      updated_at: ts12,
    });
    await d1.prepare(`INSERT INTO daily_publishing_quota (ist_date, successful_uploads_count, max_limit) VALUES (?, 1, 2)`).bind(day).run();
    await d1.prepare(`INSERT INTO ig_backfill_daily_usage (id, profile_id, usage_date, upload_count, max_daily_limit) VALUES ('u_1', 'prof_audit_1', ?, 1, 2)`).bind(day).run();
    await d1.prepare(`INSERT INTO drive_upload_records (id, drive_file_id, youtube_video_id, youtube_video_url, privacy_status, ist_date, slot_time_ist, published_at) VALUES ('drv_rec_1', 'drv_overlap_1', 'yt_overlap_1', 'https://youtube.com/shorts/yt_overlap_1', 'private', ?, '12:00', ?)`).bind(day, ts12).run();
    await d1.prepare(`INSERT INTO upload_jobs (id, reel_id, shortcode, account_username, original_reel_url, status, drive_file_id, youtube_video_id, detected_at, completed_at, updated_at) VALUES ('job_overlap_1', 'reel_Overlap01', 'Overlap01', 'creator', 'https://instagram.com/reel/Overlap01/', 'COMPLETED', 'drv_overlap_1', 'yt_overlap_1', ?, ?, ?)`).bind(ts12, ts12, ts12).run();
    await d1.prepare(`INSERT INTO ig_backfill_reels (id, profile_id, shortcode, canonical_url, published_at, discovery_provider, processing_status, drive_file_id, youtube_video_id, processed_at, updated_at) VALUES ('bf_overlap_1', 'prof_audit_1', 'Overlap01', 'https://instagram.com/reel/Overlap01/', ?, 'TEST', 'COMPLETED', 'drv_overlap_1', 'yt_overlap_1', ?, ?)`).bind(istMs(day, '10:00'), ts12, ts12).run();
    await Repository.upsertUploadRegistry({
      shortcode: 'Overlap01',
      reel_id: 'reel_Overlap01',
      drive_file_id: 'drv_overlap_1',
      youtube_video_id: 'yt_overlap_1',
      publishing_status: 'PUBLISHED',
      job_id: 'job_overlap_1',
      upload_timestamp: ts12,
    });

    const usageSingle = await GlobalPublishingGateService.getCombinedPublishingUsage({
      nowMs: istMs(day, '13:00'),
    });
    assert.strictEqual(usageSingle.publishedToday, 1, 'One Reel in all 5 tables MUST count exactly 1 today');
    assert.strictEqual(usageSingle.publishedThisWeek, 1, 'One Reel in all 5 tables MUST count exactly 1 this week');

    // Add partial representations of Reel 2 ('Bridge02') sharing shortcode/drive_file_id without direct yt ID match on upload_jobs
    await Repository.addDriveQueueItem({
      id: 'dq_bridge_2',
      drive_file_id: 'drv_bridge_2',
      drive_filename: 'reel_Bridge02_creator.mp4',
      drive_created_time: '2027-03-01T00:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 512,
      position: 2,
      queue_status: 'PUBLISHED',
      retry_count: 0,
      max_retries: 3,
      discovered_at: ts12,
      created_at: ts12,
      updated_at: ts12,
    });
    await d1.prepare(`INSERT INTO drive_upload_records (id, drive_file_id, youtube_video_id, youtube_video_url, privacy_status, ist_date, slot_time_ist, published_at) VALUES ('drv_rec_2', 'drv_bridge_2', 'yt_bridge_2', 'https://youtube.com/shorts/yt_bridge_2', 'private', ?, '18:30', ?)`).bind(day, ts12).run();
    await d1.prepare(`INSERT INTO upload_jobs (id, reel_id, shortcode, account_username, original_reel_url, status, drive_file_id, youtube_video_id, detected_at, completed_at, updated_at) VALUES ('job_bridge_2', 'reel_Bridge02', 'Bridge02', 'creator', 'https://instagram.com/reel/Bridge02/', 'COMPLETED', 'drv_bridge_2', NULL, ?, ?, ?)`).bind(ts12, ts12, ts12).run();

    const usageTwoReels = await GlobalPublishingGateService.getCombinedPublishingUsage({
      nowMs: istMs(day, '19:00'),
    });
    assert.strictEqual(usageTwoReels.publishedToday, 2, 'Partial rows bridged by drive_file_id/shortcode must unify cleanly');
    console.log('  ✓ Test 1 Passed: Overlapping + cross-table bridged representations count strictly once per Reel.');

    // =========================================================================
    // TEST 2 & 3: Backfill Publish + Drive FIFO Publish = Distinct 2/2 Total
    // =========================================================================
    console.log('[Test 2-3] Separate Backfill + Drive FIFO publications count once each (total 2/2)...');
    const env2 = createFullSchemaD1();
    Repository.resetDemo();
    Repository.setD1Database(env2.d1);
    delete process.env.ENVIRONMENT;
    delete process.env.AUTOSHORTS_PRODUCTION_MODE;
    process.env.NODE_ENV = 'test';

    await Repository.updatePublishingScheduleSettings({
      is_enabled: true,
      daily_target: 2,
      timezone: 'Asia/Kolkata',
      slots: ['12:00', '18:30'],
      min_interval_hours: 6.0,
      weekly_target: 14,
    });

    const bfSub = await InstagramBackfillService.submitProfile(
      { profileUrl: 'https://instagram.com/audit_bf_two/', confirmedRights: true, operatorIdentity: 'op' },
      {
        customCandidates: [
          { shortcode: 'BfAuditA001', canonicalUrl: 'https://instagram.com/reel/BfAuditA001/', publishedAt: istMs('2027-04-01', '10:00') },
          { shortcode: 'BfAuditB002', canonicalUrl: 'https://instagram.com/reel/BfAuditB002/', publishedAt: istMs('2027-04-01', '09:00') },
        ],
      }
    );
    const bfDay = '2027-04-05';
    const bfRes = await InstagramBackfillService.runDailyBatch(bfSub.profile!.id, {
      dateStr: bfDay,
      nowMs: istMs(bfDay, '12:00'),
    });
    assert.strictEqual(bfRes.processedCount, 1);

    const afterBfUsage = await GlobalPublishingGateService.getCombinedPublishingUsage({
      nowMs: istMs(bfDay, '12:30'),
    });
    assert.strictEqual(afterBfUsage.publishedToday, 1, '1 Backfill publish counts as 1 (never doubled across ig_backfill + quota)');

    // Second Reel via Drive FIFO at 18:30 IST (6.5h later)
    await Repository.addDriveQueueItem({
      id: 'dq_audit_2',
      drive_file_id: 'drv_audit_2',
      drive_filename: 'reel_DrvAudit2.mp4',
      drive_created_time: '2027-04-01T00:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 1000,
      position: 1,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: new Date(istMs(bfDay, '18:30')).toISOString(),
      created_at: new Date(istMs(bfDay, '18:30')).toISOString(),
      updated_at: new Date(istMs(bfDay, '18:30')).toISOString(),
    });
    const drvRes = await DriveShortsSchedulerService.processSchedulerTick({
      nowMs: istMs(bfDay, '18:30'),
      mock: true,
      skipDriveSync: true,
    });
    assert.strictEqual(drvRes.status, 'PUBLISHED');
    assert.strictEqual(drvRes.publishedToday, 2);

    const afterBothUsage = await GlobalPublishingGateService.getCombinedPublishingUsage({
      nowMs: istMs(bfDay, '19:00'),
    });
    assert.strictEqual(afterBothUsage.publishedToday, 2, '1 Backfill + 1 Drive FIFO = 2 total');

    // =========================================================================
    // TEST 4: Idempotent & Concurrency-Safe recordConfirmedGlobalPublish + Retry
    // =========================================================================
    console.log('[Test 4] Testing recordConfirmedGlobalPublish idempotency & concurrency...');
    const idemDay = '2027-04-10';
    const idemNow = istMs(idemDay, '12:00');
    const concCredits = await Promise.all([
      GlobalPublishingGateService.recordConfirmedGlobalPublish({
        nowMs: idemNow,
        dailyLimit: 5,
        youtubeVideoId: 'yt_idem_001',
        shortcode: 'IdemSc01',
        reelId: 'reel_IdemSc01',
        driveFileId: 'drv_idem_01',
        jobId: 'job_idem_01',
      }),
      GlobalPublishingGateService.recordConfirmedGlobalPublish({
        nowMs: idemNow,
        dailyLimit: 5,
        youtubeVideoId: 'yt_idem_001',
        shortcode: 'IdemSc01',
      }),
      GlobalPublishingGateService.recordConfirmedGlobalPublish({
        nowMs: idemNow,
        dailyLimit: 5,
        shortcode: 'IdemSc01',
        driveFileId: 'drv_idem_01',
      }),
      GlobalPublishingGateService.recordConfirmedGlobalPublish({
        nowMs: idemNow,
        dailyLimit: 5,
        reelId: 'reel_IdemSc01',
      }),
    ]);

    assert.strictEqual(
      concCredits.filter((c) => c.credited).length,
      1,
      'Concurrent/repeated recordConfirmedGlobalPublish for same Reel MUST credit strictly once'
    );
    const qIdem = await Repository.getDailyPublishingQuota(idemDay);
    assert.strictEqual(qIdem?.successful_uploads_count, 1, 'Quota must remain 1 after concurrent + alias calls');

    // =========================================================================
    // TEST 5: Failed & Ambiguous Uploads Do Not Count Toward Quota
    // =========================================================================
    console.log('[Test 5] Confirming FAILED and AMBIGUOUS_UPLOAD never count as published...');
    const failDay = '2027-04-15';
    const failIso = new Date(istMs(failDay, '12:00')).toISOString();
    const env5 = createFullSchemaD1();
    Repository.resetDemo();
    Repository.setD1Database(env5.d1);
    await env5.d1.prepare(`INSERT INTO upload_jobs (id, reel_id, shortcode, account_username, original_reel_url, status, detected_at, updated_at) VALUES ('j_fail', 'reel_Fail01', 'Fail01', 'creator', 'https://instagram.com/reel/Fail01/', 'FAILED', ?, ?)`).bind(failIso, failIso).run();
    await env5.d1.prepare(`INSERT INTO upload_jobs (id, reel_id, shortcode, account_username, original_reel_url, status, encrypted_youtube_upload_session_uri, detected_at, updated_at) VALUES ('j_ambig', 'reel_Ambig01', 'Ambig01', 'creator', 'https://instagram.com/reel/Ambig01/', 'AMBIGUOUS_UPLOAD', 'enc:uri', ?, ?)`).bind(failIso, failIso).run();
    await env5.d1.prepare(`INSERT INTO ig_backfill_profiles (id, profile_url, username, authorization_status) VALUES ('p5', 'https://instagram.com/u5/', 'u5', 'AUTHORIZED')`).run();
    await env5.d1.prepare(`INSERT INTO ig_backfill_reels (id, profile_id, shortcode, canonical_url, published_at, discovery_provider, processing_status, updated_at) VALUES ('bf_fail', 'p5', 'FailBf', 'https://instagram.com/reel/FailBf/', 1, 'TEST', 'FAILED', ?)`).bind(failIso).run();

    const failUsage = await GlobalPublishingGateService.getCombinedPublishingUsage({
      nowMs: istMs(failDay, '13:00'),
    });
    assert.strictEqual(failUsage.publishedToday, 0, 'FAILED and AMBIGUOUS_UPLOAD must count 0');
    assert.strictEqual(failUsage.publishedThisWeek, 0);
    assert.strictEqual(failUsage.lastPublishedAt, null);

    // =========================================================================
    // TEST 6: Cross-Pipeline Concurrent Attempt on Same Reel -> One Claim Wins
    // =========================================================================
    console.log('[Test 6] Concurrent pipelines competing for the same Reel shortcode -> strictly 1 upload...');
    const env6 = createFullSchemaD1();
    Repository.resetDemo();
    Repository.setD1Database(env6.d1);
    await seedAuthAndRights();
    await Repository.updatePublishingScheduleSettings({
      is_enabled: true,
      daily_target: 2,
      timezone: 'Asia/Kolkata',
      slots: ['12:00', '18:30'],
      min_interval_hours: 6.0,
      weekly_target: 14,
    });
    await Repository.updateAutomationSettings({ default_visibility: 'private' });

    const mockMp4 = Buffer.from('000000206674797069736f6d', 'hex');
    let ytInsertCount = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_race', name: 'Instagram Reels Backup' }] }), { status: 200 });
      }
      if (urlStr.includes('upload/drive/v3/files?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/race1' } });
      }
      if (urlStr === 'https://upload.drive.test/race1') {
        return new Response(JSON.stringify({ id: 'drv_race_1', name: 'race.mp4' }), { status: 200 });
      }
      if (urlStr.includes('drive/v3/files/drv_race_1?alt=media')) {
        return new Response(init?.method === 'HEAD' ? null : mockMp4, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(mockMp4.byteLength) },
        });
      }
      if (urlStr.includes('drive/v3/files/drv_race_1')) {
        return new Response(JSON.stringify({ id: 'drv_race_1', size: String(mockMp4.byteLength), trashed: false }), { status: 200 });
      }
      if (urlStr.includes('upload/youtube/v3/videos?uploadType=resumable')) {
        ytInsertCount++;
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/race1' } });
      }
      if (urlStr === 'https://upload.youtube.test/race1') {
        return new Response(JSON.stringify({ id: 'ytRaceWin01' }), { status: 200 });
      }
      if (urlStr.includes('youtube/v3/videos?part=snippet')) {
        return new Response(JSON.stringify({ items: [{ id: 'ytRaceWin01', status: { privacyStatus: 'private', uploadStatus: 'uploaded' } }] }), { status: 200 });
      }
      if (urlStr.includes('example.com/race.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : mockMp4, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(mockMp4.byteLength) },
        });
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const raceShortcode = 'RaceShort01';
    const raceDay = '2027-04-20';
    const raceNow = istMs(raceDay, '12:00');
    const raceProfile = await InstagramBackfillService.submitProfile(
      { profileUrl: 'https://instagram.com/race_profile/', confirmedRights: true, operatorIdentity: 'op' },
      { customCandidates: [{ shortcode: raceShortcode, canonicalUrl: `https://instagram.com/reel/${raceShortcode}/`, publishedAt: raceNow - 100000 }] }
    );

    let backfillAdapterCalls = 0;
    const [subOutcome, bfOutcome] = await Promise.all([
      PipelineService.processSubmission(
        {
          reelUrl: `https://instagram.com/reel/${raceShortcode}/`,
          directVideoUrl: 'https://example.com/race.mp4',
          confirmedRights: true,
        },
        { nowMs: raceNow }
      ),
      InstagramBackfillService.runDailyBatch(raceProfile.profile!.id, {
        dateStr: raceDay,
        nowMs: raceNow,
        uploadAdapter: async () => {
          backfillAdapterCalls++;
          return {
            success: true,
            videoId: 'ytRaceBf01',
            videoUrl: 'https://youtube.com/shorts/ytRaceBf01',
          };
        },
      }),
    ]);

    const totalUploadsTriggered = ytInsertCount + backfillAdapterCalls;
    assert.strictEqual(totalUploadsTriggered, 1, `Concurrent pipelines triggered ${totalUploadsTriggered} uploads instead of 1`);
    assert.ok(subOutcome.id);
    assert.ok(bfOutcome.lastPosition >= 0);

    // =========================================================================
    // TEST 7: Production Rejects forceSlot / sandbox / mock + Retry Recon Guard
    // =========================================================================
    console.log('[Test 7] Verifying Production rejects all bypass flags and protects AMBIGUOUS_UPLOAD retries...');
    process.env.ENVIRONMENT = 'production';
    process.env.AUTOSHORTS_PRODUCTION_MODE = 'true';

    const r1 = await driveTickRoute.POST(makeAuthedReq('https://autoshorts.local/api/drive-queue/tick', { forceSlot: true }));
    assert.strictEqual(r1.status, 403, 'Production /api/drive-queue/tick must forbid forceSlot');

    const r2 = await driveTickRoute.POST(makeAuthedReq('https://autoshorts.local/api/drive-queue/tick', { mock: true }));
    assert.strictEqual(r2.status, 403, 'Production /api/drive-queue/tick must forbid mock');

    const r3 = await oldPublishRoute.POST(makeAuthedReq('https://autoshorts.local/api/old-videos/publish-next', { mock: true }));
    assert.strictEqual(r3.status, 403, 'Production /api/old-videos/publish-next must forbid mock');

    const r4 = await submitReelRoute.POST(makeAuthedReq('https://autoshorts.local/api/reels/submit', {
      reelUrl: 'https://www.instagram.com/reel/BypassProd1/',
      confirmedRights: true,
      sandbox: true,
    }));
    assert.strictEqual(r4.status, 403, 'Production /api/reels/submit must forbid sandbox');

    const r5 = await syncNowRoute.POST(makeAuthedReq('https://autoshorts.local/api/automation/sync-now', { sandbox: true }));
    assert.strictEqual(r5.status, 403, 'Production /api/automation/sync-now must forbid sandbox');

    const r6 = await bulkSubmitRoute.POST(makeAuthedReq('https://autoshorts.local/api/reels/bulk/submit', {
      rawUrlsText: 'https://www.instagram.com/reel/BypassProd1/',
      confirmedRights: true,
      sandbox: true,
    }));
    assert.strictEqual(r6.status, 403, 'Production /api/reels/bulk/submit must forbid sandbox');

    const r7 = await bulkProcessRoute.POST(makeAuthedReq('https://autoshorts.local/api/reels/bulk/process-next', { sandbox: true }));
    assert.strictEqual(r7.status, 403, 'Production /api/reels/bulk/process-next must forbid sandbox');

    await assert.rejects(
      () => DriveShortsSchedulerService.processSchedulerTick({ forceSlot: true, nowMs: raceNow }),
      /PRODUCTION_GUARD/
    );
    await assert.rejects(
      () => PipelineService.processSubmission(
        { reelUrl: 'https://www.instagram.com/reel/BypassProd2/', confirmedRights: true },
        { sandbox: true, nowMs: raceNow }
      ),
      /PRODUCTION_GUARD/
    );
    await assert.rejects(
      () => PipelineService.runSync({ sandbox: true, force: true }),
      /PRODUCTION_GUARD/
    );

    const seqBatch = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      targetCount: 1,
      nowMs: raceNow,
      customCandidates: [{ shortcode: 'SeqMockBlk1', originalUrl: 'https://instagram.com/reel/SeqMockBlk1/', publishedAt: '2027-04-01T10:00:00.000Z' }],
    });
    const seqMockBlocked = await SequentialSchedulerService.processBatchTick(seqBatch.batch!.batch_id, { mock: true, nowMs: raceNow });
    assert.strictEqual(seqMockBlocked.success, false);
    assert.ok(seqMockBlocked.error?.includes('PRODUCTION_GUARD'));

    // Retry AMBIGUOUS_UPLOAD missing drive_file_id must refuse blind re-upload even with encrypted session URI
    const ambigNoDrive = await Repository.addUploadJob({
      reel_id: 'reel_AmbigNoDrv1',
      shortcode: 'AmbigNoDrv1',
      original_reel_url: 'https://instagram.com/reel/AmbigNoDrv1/',
      account_username: 'creator',
      caption: 'Ambig without drive file',
      status: 'AMBIGUOUS_UPLOAD',
      encrypted_youtube_upload_session_uri: encryptToken('https://upload.youtube.test/ambig_nodrv'),
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Global quota dedup test fixture confirmation',
    });
    await assert.rejects(
      () => PipelineService.retryJob(ambigNoDrive.id, { nowMs: istMs('2027-04-21', '12:00') }),
      /refusing blind re-upload/i
    );

    // Retry job on shortcode already marked RECONCILIATION_REQUIRED in upload_registry must block re-upload
    await GlobalDuplicatePreventionService.markReconciliationRequired('AmbigRegBlk1', 'Interrupted elsewhere');
    const regBlkJob = await Repository.addUploadJob({
      reel_id: 'reel_AmbigRegBlk1',
      shortcode: 'AmbigRegBlk1',
      original_reel_url: 'https://instagram.com/reel/AmbigRegBlk1/',
      account_username: 'creator',
      caption: 'Blocked by registry reconciliation',
      drive_file_id: 'drv_race_1',
      status: 'FAILED',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Global quota dedup test fixture confirmation',
    });
    const ytCallsBefore = ytInsertCount;
    await assert.rejects(
      () => PipelineService.retryJob(regBlkJob.id, { nowMs: istMs('2027-04-21', '12:00') }),
      /reconciliation|RECONCILIATION_REQUIRED/i
    );
    assert.strictEqual(ytInsertCount, ytCallsBefore, 'retryJob must NEVER upload when upload_registry holds RECONCILIATION_REQUIRED');

    console.log('  ✓ Test 7 Passed: Production bypass flags rejected (403/PRODUCTION_GUARD) & retry reconciliation verified.');
    console.log('\n================================================================');
    console.log('✓ ALL GLOBAL QUOTA DEDUP & CONCURRENCY AUDIT TESTS PASSED (7/7)');
    console.log('================================================================');
  } finally {
    globalThis.fetch = origFetch;
    if (origEnv === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = origEnv;
    if (origProdMode === undefined) delete process.env.AUTOSHORTS_PRODUCTION_MODE;
    else process.env.AUTOSHORTS_PRODUCTION_MODE = origProdMode;
    if (origNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = origNodeEnv;
    Repository.resetDemo();
  }
}

runAuditSuite().catch((err) => {
  console.error('❌ GLOBAL QUOTA DEDUP AUDIT FAILED:', err);
  process.exit(1);
});
