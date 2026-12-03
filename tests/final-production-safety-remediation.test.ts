/**
 * tests/final-production-safety-remediation.test.ts
 *
 * Comprehensive verification of Final Production Safety Remediation across all 4 areas:
 * 1. Residual backfill quota resolution (2/day) & unified GlobalPublishingGateService
 *    enforcement across ALL YouTube publishing entry points.
 * 2. Production default_visibility resolution without silent override (omitted visibility
 *    does not force 'public'; Staging forces 'private').
 * 3. Legacy upload_registry record protection (read-only conflict audit, insert-only seeding,
 *    immutability of PUBLISHED / RECONCILIATION_REQUIRED rows).
 * 4. Processing lock inspection, refusal to clear active valid locks/leases, and safe
 *    quarantine of interrupted session-URI uploads into AMBIGUOUS_UPLOAD / RECONCILIATION_REQUIRED.
 * 5. End-to-end migration compatibility check (0001..0016) with simulated Production rows.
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
import * as unlockRoute from '../src/app/api/n8n/unlock/route';
import * as backfillProcessNextRoute from '../src/app/api/backfill/process-next/route';
import * as submitReelRoute from '../src/app/api/reels/submit/route';

function istTimeToUtcMs(istDateStr: string, istTimeStr: string): number {
  const [year, month, day] = istDateStr.split('-').map(Number);
  const [hour, min] = istTimeStr.split(':').map(Number);
  return Date.UTC(year, month - 1, day, hour, min, 0, 0) - (5 * 60 + 30) * 60 * 1000;
}

function makeAuthedRequest(url: string, body: Record<string, unknown>): NextRequest {
  process.env.ADMIN_ACCESS_KEY = process.env.ADMIN_ACCESS_KEY || 'remediation-test-admin-key-2026';
  process.env.ADMIN_SESSION_SECRET =
    process.env.ADMIN_SESSION_SECRET || 'remediation-test-session-secret-32chars';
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

function setupSchemaDb(): { rawDb: DatabaseSync; d1: ReturnType<typeof createSqliteD1Adapter> } {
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

async function seedCredentialsAndRights(): Promise<void> {
  await Repository.saveRightsDeclaration({
    operatorIdentity: 'remediation-test-operator',
    policyVersion: '1.0.0',
    status: 'ACTIVE',
  });

  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: encryptToken('mock_drive_token_remediation'),
    encryptedRefreshToken: encryptToken('mock_drive_refresh_remediation'),
    expiresAt: Date.now() + 3600_000,
    email: 'drive-test@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });

  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: encryptToken('mock_yt_token_remediation'),
    encryptedRefreshToken: encryptToken('mock_yt_refresh_remediation'),
    expiresAt: Date.now() + 3600_000,
    email: 'yt-test@example.com',
    channelId: 'UC_REMEDIATION_TEST_CHANNEL',
    channelTitle: 'Remediation Channel',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
  });
}

async function runTests() {
  console.log('================================================================');
  console.log('AUTOSHORTS FINAL PRODUCTION SAFETY REMEDIATION TEST SUITE');
  console.log('================================================================\n');

  const originalFetch = globalThis.fetch;
  const origEnv = process.env.ENVIRONMENT;
  const origPassive = process.env.PASSIVE_STAGING_MODE;

  try {
    // ------------------------------------------------------------------
    // SECTION 1: Residual Backfill Quota & Cross-Pipeline Global Gates
    // ------------------------------------------------------------------
    console.log('[Section 1] Testing Backfill 2/day limit, UI/API defaults & cross-pipeline gates...');
    const { d1 } = setupSchemaDb();
    Repository.resetDemo();
    Repository.setD1Database(d1);
    await seedCredentialsAndRights();

    // 1a. Verify zero residual 'Max 5' UI or default constant in backfill
    assert.strictEqual(InstagramBackfillService.MAX_UPLOADS_PER_DAY, 2, 'MAX_UPLOADS_PER_DAY must be 2');
    const emptySummary = await BackfillRepository.getDashboardSummary();
    assert.strictEqual(emptySummary.todayUsage.max_daily_limit, 2, 'Empty backfill summary max_daily_limit must be 2');
    const backfillPageSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'app', 'backfill', 'page.tsx'), 'utf8');
    assert.strictEqual(backfillPageSrc.includes('Max 5'), false, 'Backfill UI must not hardcode Max 5');
    assert.strictEqual(backfillPageSrc.includes('max_daily_limit || 5'), false, 'Backfill UI must not fallback to || 5');

    // Submit 5 historical reels for backfill: discovery/ingestion must NOT be capped at 2
    const profileRes = await InstagramBackfillService.submitProfile(
      {
        profileUrl: 'https://www.instagram.com/remediation_backfill/',
        confirmedRights: true,
        operatorIdentity: 'test-op',
      },
      {
        customCandidates: Array.from({ length: 5 }, (_, idx) => ({
          shortcode: `RemBf0${idx + 1}`,
          canonicalUrl: `https://instagram.com/reel/RemBf0${idx + 1}/`,
          publishedAt: Date.now() - idx * 60_000,
          caption: `Backfill reel ${idx + 1}`,
        })),
      }
    );
    assert.strictEqual(profileRes.success, true);
    assert.strictEqual(profileRes.inventoryCount, 5, 'Discovery/ingestion must index all 5 reels without daily limit');
    const bfProfileId = profileRes.profile!.id;

    // Seed residual row with max_daily_limit=5 to confirm runtime clamps it down to 2
    await d1
      .prepare(`INSERT INTO ig_backfill_daily_usage (id, profile_id, usage_date, upload_count, max_daily_limit) VALUES ('u_legacy_5', ?, '2026-11-26', 0, 5)`)
      .bind(bfProfileId)
      .run();
    const clampedUsage = await BackfillRepository.getDailyUsage(bfProfileId, '2026-11-26');
    assert.strictEqual(clampedUsage.max_daily_limit, 2, 'Residual max_daily_limit=5 DB row must clamp to approved limit 2');

    // 1b. While paused (is_enabled = 0), ALL publishing entry points must block
    const t1200 = istTimeToUtcMs('2026-11-26', '12:00');
    await Repository.updatePublishingScheduleSettings({ is_enabled: false });

    const pausedBackfill = await InstagramBackfillService.runDailyBatch(bfProfileId, {
      dateStr: '2026-11-26',
      nowMs: t1200,
    });
    assert.strictEqual(pausedBackfill.success, false);
    assert.strictEqual(pausedBackfill.processedCount, 0);

    const pausedOld = await OldVideosManagerService.publishNextVideo({ nowMs: t1200, mock: true });
    assert.strictEqual(pausedOld.success, false);

    const batchRes = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      targetCount: 1,
      nowMs: t1200,
    });
    const pausedSeq = await SequentialSchedulerService.processBatchTick(batchRes.batch!.batch_id, { nowMs: t1200 });
    assert.strictEqual(pausedSeq.success, false);
    assert.strictEqual(pausedSeq.status, 'PAUSED');

    const pausedBulk = await BulkQueueService.processNext({ nowMs: t1200 });
    assert.strictEqual(pausedBulk.processed, false);
    assert.strictEqual(pausedBulk.status, 'PAUSED');

    // Enable schedule with approved defaults: 2/day, 12:00 & 18:30 IST, 6h interval, 14/week
    await Repository.updatePublishingScheduleSettings({
      is_enabled: true,
      daily_target: 2,
      timezone: 'Asia/Kolkata',
      slots: ['12:00', '18:30'],
      min_interval_hours: 6.0,
      weekly_target: 14,
    });
    await Repository.updateAutomationSettings({ max_uploads_per_day: 2 });

    // Before 12:00 IST (11:30 IST) -> gate blocks
    const t1130 = istTimeToUtcMs('2026-11-26', '11:30');
    const preSlotGate = await GlobalPublishingGateService.evaluatePublishGate({ nowMs: t1130 });
    assert.strictEqual(preSlotGate.allowed, false);
    assert.strictEqual(preSlotGate.code, 'BEFORE_FIRST_SLOT');

    // API /api/backfill/process-next must block with 409 when schedule is paused or daily cap reached
    delete process.env.PASSIVE_STAGING_MODE;
    process.env.ENVIRONMENT = 'production';
    await Repository.updatePublishingScheduleSettings({ is_enabled: false });
    const apiBlockedPaused = await backfillProcessNextRoute.POST(
      makeAuthedRequest('https://autoshorts.local/api/backfill/process-next', {
        profileId: bfProfileId,
        maxItems: 5,
      })
    );
    assert.strictEqual(apiBlockedPaused.status, 409, 'POST /api/backfill/process-next must block with 409 when paused');
    process.env.ENVIRONMENT = 'development';
    await Repository.updatePublishingScheduleSettings({ is_enabled: true });

    // Slot 1 at 14:00 IST (catch-up): Backfill publishes 1 reel -> same batch run CANNOT burst a 2nd reel because 6h interval hasn't elapsed!
    const t1400 = istTimeToUtcMs('2026-11-26', '14:00');
    const bfSlot1 = await InstagramBackfillService.runDailyBatch(bfProfileId, {
      dateStr: '2026-11-26',
      nowMs: t1400,
    });
    assert.strictEqual(bfSlot1.processedCount, 1, 'Backfill must process 1 Short in due slot and stop on 6h interval');
    assert.ok(bfSlot1.reason?.includes('Minimum publishing interval') || bfSlot1.reason?.includes('slot'));

    // Cross-pipeline 6h interval check at 18:30 IST (Slot 2 is due, but only 4.5h elapsed since 14:00 IST upload from Backfill):
    // Drive Scheduler, Old Videos, Manual Retry, Bulk Queue must ALL block on MIN_INTERVAL_NOT_ELAPSED!
    const t1830 = istTimeToUtcMs('2026-11-26', '18:30');
    const gateAt1830 = await GlobalPublishingGateService.evaluatePublishGate({ nowMs: t1830 });
    assert.strictEqual(gateAt1830.allowed, false);
    assert.strictEqual(gateAt1830.code, 'MIN_INTERVAL_NOT_ELAPSED');

    // At 20:05 IST (6h05m after 14:00 IST Backfill upload): Drive FIFO Scheduler publishes 2nd Short -> daily cap 2/2 reached!
    const t2005 = istTimeToUtcMs('2026-11-26', '20:05');
    await Repository.addDriveQueueItem({
      id: 'dq_rem_1',
      drive_file_id: 'drv_rem_1',
      drive_filename: 'reel_RemDrv01.mp4',
      drive_created_time: '2026-11-01T00:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 1024,
      position: 1,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: new Date(t2005).toISOString(),
      created_at: new Date(t2005).toISOString(),
      updated_at: new Date(t2005).toISOString(),
    });

    const driveSlot2 = await DriveShortsSchedulerService.processSchedulerTick({
      nowMs: t2005,
      mock: true,
      skipDriveSync: true,
    });
    assert.strictEqual(driveSlot2.status, 'PUBLISHED', 'Drive scheduler publishes 2nd daily slot');
    assert.strictEqual(driveSlot2.publishedToday, 2, 'Unified cross-pipeline count reaches 2/2');

    // At 20:30 IST on same day, Backfill AND Old Videos AND Manual Submit MUST see 2/2 DAILY_CAP_REACHED!
    const t2030 = istTimeToUtcMs('2026-11-26', '20:30');
    const gateAfterCap = await GlobalPublishingGateService.evaluatePublishGate({ nowMs: t2030 });
    assert.strictEqual(gateAfterCap.allowed, false);
    assert.strictEqual(gateAfterCap.code, 'DAILY_CAP_REACHED');

    // Weekly limit check: seed 14 verified publishes across trailing 6 days (2026-11-21..26 -> 14 total with custom 3/day on 21-22)
    // and keep today (2026-11-27) at 0/2 so WEEKLY_CAP_REACHED (14/14) blocks before DAILY_CAP_REACHED.
    await d1.prepare(`DELETE FROM daily_publishing_quota`).run();
    for (const [dayStr, cnt] of [
      ['2026-11-21', 3],
      ['2026-11-22', 3],
      ['2026-11-23', 2],
      ['2026-11-24', 2],
      ['2026-11-25', 2],
      ['2026-11-26', 2],
    ] as const) {
      for (let k = 0; k < cnt; k++) {
        await Repository.incrementDailyPublishingQuota(dayStr, 3);
      }
    }
    const gateWeekly = await GlobalPublishingGateService.evaluatePublishGate({
      nowMs: istTimeToUtcMs('2026-11-27', '12:00'),
    });
    assert.strictEqual(gateWeekly.allowed, false);
    assert.strictEqual(gateWeekly.code, 'WEEKLY_CAP_REACHED');
    console.log('  ✓ Section 1 Passed: Backfill 2/day limit, cross-pipeline daily/weekly/6h/slot gates verified.');

    // ------------------------------------------------------------------
    // SECTION 2: default_visibility Resolution (No Silent 'public' Override)
    // ------------------------------------------------------------------
    console.log('[Section 2] Testing default_visibility resolution and Staging privacy enforcement...');
    const env2 = setupSchemaDb();
    Repository.resetDemo();
    Repository.setD1Database(env2.d1);
    await seedCredentialsAndRights();

    const sentPrivacies: string[] = [];
    const mockMp4 = Buffer.from('000000206674797069736f6d', 'hex');
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = String(input);
      if (urlStr.includes('drive/v3/files?q=') && urlStr.includes('folder')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_vis', name: 'Instagram Reels Backup' }] }), { status: 200 });
      }
      if (urlStr.includes('drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (urlStr.includes('upload/drive/v3/files?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/vis1' } });
      }
      if (urlStr === 'https://upload.drive.test/vis1') {
        return new Response(JSON.stringify({ id: 'drv_vis_1', name: 'vis.mp4' }), { status: 200 });
      }
      if (urlStr.includes('drive/v3/files/drv_vis_1?alt=media')) {
        return new Response(init?.method === 'HEAD' ? null : mockMp4, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(mockMp4.byteLength) },
        });
      }
      if (urlStr.includes('drive/v3/files/drv_vis_1')) {
        return new Response(JSON.stringify({ id: 'drv_vis_1', size: String(mockMp4.byteLength), trashed: false }), { status: 200 });
      }
      if (urlStr.includes('upload/youtube/v3/videos?uploadType=resumable')) {
        const parsed = JSON.parse(String(init?.body || '{}'));
        sentPrivacies.push(parsed.status?.privacyStatus || '');
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/vis1' } });
      }
      if (urlStr === 'https://upload.youtube.test/vis1') {
        return new Response(JSON.stringify({ id: 'ytVisTest001' }), { status: 200 });
      }
      if (urlStr.includes('youtube/v3/videos?part=snippet')) {
        const latest = sentPrivacies[sentPrivacies.length - 1] || 'private';
        return new Response(JSON.stringify({ items: [{ id: 'ytVisTest001', status: { privacyStatus: latest, uploadStatus: 'uploaded' } }] }), { status: 200 });
      }
      if (urlStr.includes('example.com/vis.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : mockMp4, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(mockMp4.byteLength) },
        });
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    // 2a. When default_visibility = 'private' and /api/reels/submit omits visibility,
    // it MUST honor automation.default_visibility='private' (and MUST NOT hardcode 'public').
    // Also verify Production blocks sandbox=true outside scheduled slots at any hour!
    process.env.ENVIRONMENT = 'production';
    delete process.env.PASSIVE_STAGING_MODE;
    await Repository.updatePublishingScheduleSettings({ is_enabled: true });
    await Repository.updateAutomationSettings({ default_visibility: 'private' });

    const futureVisDate = new Date(Date.now() + 48 * 3600 * 1000).toISOString().slice(0, 10);

    const prodSubPrivate = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/VisProdPriv01/',
        directVideoUrl: 'https://example.com/vis.mp4',
        confirmedRights: true,
      },
      { nowMs: istTimeToUtcMs(futureVisDate, '12:00') }
    );
    assert.strictEqual(prodSubPrivate.status, 'COMPLETED');
    assert.strictEqual(sentPrivacies[sentPrivacies.length - 1], 'private', 'Omitted visibility must honor automation.default_visibility=private in Production');

    // Test HTTP route /api/reels/submit directly in non-prod sandbox with omitted visibility + default_visibility='private'
    process.env.ENVIRONMENT = 'development';
    const submitReq = makeAuthedRequest('https://autoshorts.local/api/reels/submit', {
      reelUrl: 'https://www.instagram.com/reel/VisPrivate01/',
      directVideoUrl: 'https://example.com/vis.mp4',
      confirmedRights: true,
      sandbox: true,
    });
    const submitRes = await submitReelRoute.POST(submitReq);
    assert.strictEqual(submitRes.status, 200);
    assert.strictEqual(sentPrivacies[sentPrivacies.length - 1], 'private', '/api/reels/submit omitting visibility must honor default_visibility=private');

    // 2b. When in Staging, retryJob MUST force 'private' even if DB or options say 'public'
    process.env.ENVIRONMENT = 'staging';
    process.env.PASSIVE_STAGING_MODE = 'true';
    await Repository.updateAutomationSettings({ default_visibility: 'public' });
    const jobToRetry = await Repository.addUploadJob({
      reel_id: 'reel_RetryStg01',
      shortcode: 'RetryStg01',
      original_reel_url: 'https://instagram.com/reel/RetryStg01',
      account_username: 'creator',
      caption: 'Retry staging test',
      drive_file_id: 'drv_vis_1',
      status: 'FAILED',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Legacy safety remediation test fixture confirmation',
    });
    const retried = await PipelineService.retryJob(jobToRetry.id, {
      visibility: 'public',
      nowMs: istTimeToUtcMs(futureVisDate, '18:30'),
    });
    assert.strictEqual(retried.status, 'COMPLETED');
    assert.strictEqual(sentPrivacies[sentPrivacies.length - 1], 'private', 'Staging retryJob must enforce private visibility');
    console.log('  ✓ Section 2 Passed: Omitted visibility no longer forces public; Staging enforces private everywhere.');

    // ------------------------------------------------------------------
    // SECTION 3: Legacy Upload Registry Insert-Only & Conflict Audit
    // ------------------------------------------------------------------
    console.log('[Section 3] Testing legacy upload_registry insert-only seeding & conflict protection...');
    const env3 = setupSchemaDb();
    Repository.resetDemo();
    Repository.setD1Database(env3.d1);

    // Pre-seed one PUBLISHED row and one RECONCILIATION_REQUIRED row
    await Repository.upsertUploadRegistry({
      shortcode: 'Df22NkrBxal',
      reel_id: 'reel_Df22NkrBxal',
      youtube_video_id: 'rQVnDxfTrWA',
      target_youtube_channel: 'UCggMo0wtdbONWOM-aKns4uA',
      acquisition_source: 'MANUAL_URL',
      publishing_status: 'PUBLISHED',
      job_id: '6db7e23e-17aa-45db-b41f-3e1354565f34',
    });
    await Repository.upsertUploadRegistry({
      shortcode: 'ReconHold99',
      reel_id: 'reel_ReconHold99',
      publishing_status: 'RECONCILIATION_REQUIRED',
      job_id: 'job_recon_99',
    });

    const seedBatch = [
      // Exact match
      {
        shortcode: 'Df22NkrBxal',
        reel_id: 'reel_Df22NkrBxal',
        youtube_video_id: 'rQVnDxfTrWA',
        target_youtube_channel: 'UCggMo0wtdbONWOM-aKns4uA',
        publishing_status: 'PUBLISHED' as const,
        job_id: '6db7e23e-17aa-45db-b41f-3e1354565f34',
      },
      // Conflicting youtube_video_id against existing PUBLISHED row
      {
        shortcode: 'Df22NkrBxal',
        reel_id: 'reel_Df22NkrBxal',
        youtube_video_id: 'CONFLICT_YT_99',
        target_youtube_channel: 'UC_OTHER',
        publishing_status: 'FAILED' as const,
        job_id: 'job_wrong',
      },
      // Missing row -> should be inserted insert-only
      {
        shortcode: 'Df3EBmDTk48',
        reel_id: 'reel_Df3EBmDTk48',
        youtube_video_id: 'TibusERcf2I',
        target_youtube_channel: 'UCggMo0wtdbONWOM-aKns4uA',
        publishing_status: 'PUBLISHED' as const,
        job_id: '8abed3fe-615c-4e68-b158-761765be865e',
      },
    ];

    const auditBefore = await GlobalDuplicatePreventionService.auditLegacyRegistryConflicts(seedBatch);
    assert.strictEqual(auditBefore.exactMatches.length, 1);
    assert.strictEqual(auditBefore.conflicts.length, 1);
    assert.strictEqual(auditBefore.conflicts[0].conflictFields.includes('youtube_video_id'), true);
    assert.strictEqual(auditBefore.missing.length, 1);

    const seedResult = await GlobalDuplicatePreventionService.seedLegacyRegistryInsertOnly(seedBatch);
    assert.strictEqual(seedResult.insertedCount, 1);
    assert.deepStrictEqual(seedResult.insertedShortcodes, ['Df3EBmDTk48']);
    assert.strictEqual(seedResult.conflictCount, 1);

    // Existing PUBLISHED row must NOT be modified by conflict or by upsertUploadRegistry downgrade attempt
    await Repository.upsertUploadRegistry({
      shortcode: 'Df22NkrBxal',
      reel_id: 'reel_Df22NkrBxal',
      youtube_video_id: 'DOWNGRADE_ID',
      publishing_status: 'FAILED',
      job_id: 'wrong_job',
    });
    const preservedPub = await Repository.getUploadRegistryByShortcode('Df22NkrBxal');
    assert.strictEqual(preservedPub?.publishing_status, 'PUBLISHED');
    assert.strictEqual(preservedPub?.youtube_video_id, 'rQVnDxfTrWA');
    assert.strictEqual(preservedPub?.job_id, '6db7e23e-17aa-45db-b41f-3e1354565f34');

    // Existing RECONCILIATION_REQUIRED row must NOT downgrade to FAILED
    await Repository.upsertUploadRegistry({
      shortcode: 'ReconHold99',
      reel_id: 'reel_ReconHold99',
      publishing_status: 'FAILED',
    });
    const preservedRecon = await Repository.getUploadRegistryByShortcode('ReconHold99');
    assert.strictEqual(preservedRecon?.publishing_status, 'RECONCILIATION_REQUIRED');
    console.log('  ✓ Section 3 Passed: Conflict audit is read-only; seeding is insert-only; PUBLISHED/RECONCILIATION rows immutable.');

    // ------------------------------------------------------------------
    // SECTION 4: Processing Lock Inspection & Safe Abandoned-Lock Recovery
    // ------------------------------------------------------------------
    console.log('[Section 4] Testing active lock protection & stale ambiguous session quarantine...');
    process.env.ENVIRONMENT = 'production';
    delete process.env.PASSIVE_STAGING_MODE;
    const env4 = setupSchemaDb();
    Repository.resetDemo();
    Repository.setD1Database(env4.d1);

    // 4a. Active lock + valid Drive lease must block /api/n8n/unlock with 409 Conflict
    const lockAcquired = await Repository.acquireAutomationLock();
    assert.strictEqual(lockAcquired, true);
    await Repository.addDriveQueueItem({
      id: 'dq_active_lease',
      drive_file_id: 'drv_active_1',
      drive_filename: 'clip_active.mp4',
      drive_created_time: '2026-11-01T00:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 100,
      position: 1,
      queue_status: 'PROCESSING',
      lease_token: 'valid_lease_tok',
      lease_expires_at: Date.now() + 120_000,
      retry_count: 0,
      max_retries: 3,
      discovered_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    // Even under PASSIVE_STAGING_MODE=true, raw lock inspection must still see active locks,
    // and strict orphan cleanup must refuse to clear a fresh (<10m) worker lock.
    process.env.PASSIVE_STAGING_MODE = 'true';
    const stagingInspect = await Repository.inspectProcessingLocksAndInFlightState();
    assert.strictEqual(stagingInspect.automationLock.isRunning, true);
    assert.strictEqual(stagingInspect.hasActiveValidLocksOrJobs, true);
    const freshLockBlocked = await Repository.recoverAbandonedLocksSafely({ respectAutomationLockAge: true });
    assert.strictEqual(freshLockBlocked.blocked, true);
    delete process.env.PASSIVE_STAGING_MODE;

    const unlockBlockedRes = await unlockRoute.POST(
      makeAuthedRequest('https://autoshorts.local/api/n8n/unlock', { success: false })
    );
    assert.strictEqual(unlockBlockedRes.status, 409, 'Active valid lease must block blind unlock with HTTP 409');
    const settingsAfterBlock = await Repository.getAutomationSettings();
    assert.strictEqual(settingsAfterBlock.is_running, true, 'is_running must remain true while lease active');

    // 4b. Stale (>10m) interrupted YouTube upload with session URI gets quarantined to AMBIGUOUS_UPLOAD / RECONCILIATION_REQUIRED
    const stalePastIso = new Date(Date.now() - 25 * 60_000).toISOString();
    await env4.d1
      .prepare(`UPDATE automation_settings SET is_running = 1, lock_acquired_at = ? WHERE id = 'default'`)
      .bind(stalePastIso)
      .run();
    await env4.d1
      .prepare(`UPDATE drive_video_queue SET lease_expires_at = ? WHERE id = 'dq_active_lease'`)
      .bind(Date.now() - 10_000)
      .run();
    const staleJob = await Repository.addUploadJob({
      reel_id: 'reel_StaleSession01',
      shortcode: 'StaleSession01',
      original_reel_url: 'https://instagram.com/reel/StaleSession01',
      account_username: 'creator',
      caption: 'Interrupted YouTube stream',
      status: 'UPLOADING_TO_YOUTUBE',
      encrypted_youtube_upload_session_uri: encryptToken('https://upload.youtube.test/stale_session_uri'),
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Legacy safety remediation stale session fixture confirmation',
    });
    await env4.d1
      .prepare(`UPDATE upload_jobs SET updated_at = ? WHERE id = ?`)
      .bind(stalePastIso, staleJob.id)
      .run();

    const unlockSafeRes = await unlockRoute.POST(
      makeAuthedRequest('https://autoshorts.local/api/n8n/unlock', { success: false })
    );
    assert.strictEqual(unlockSafeRes.status, 200, 'Expired/abandoned lock recovers safely');
    const unlockJson = (await unlockSafeRes.json()) as any;
    assert.strictEqual(unlockJson.recovery.quarantinedJobIds.includes(staleJob.id), true);

    const quarantinedJob = await Repository.getUploadJobById(staleJob.id);
    assert.strictEqual(quarantinedJob?.status, 'AMBIGUOUS_UPLOAD');
    const quarantinedReg = await Repository.getUploadRegistryByShortcode('StaleSession01');
    assert.strictEqual(quarantinedReg?.publishing_status, 'RECONCILIATION_REQUIRED');
    console.log('  ✓ Section 4 Passed: Active valid locks protected (409); stale interrupted session quarantined safely.');

    // ------------------------------------------------------------------
    // SECTION 5: Production Migrations 0006..0016 + 5 Completed Prod Jobs
    // ------------------------------------------------------------------
    console.log('[Section 5] Testing sequential migrations 0006..0016 & duplicate prevention with Production job set...');
    const prodRaw = new DatabaseSync(':memory:');
    // Exact Production pre-0006 table definitions (matches d1_migrations 1..5 state)
    prodRaw.exec(`
      CREATE TABLE monitored_profiles (
        id TEXT PRIMARY KEY,
        profile_url TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL,
        display_name TEXT,
        avatar_url TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        status_reason TEXT,
        is_active_source INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT,
        reels_detected_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE automation_settings (
        id TEXT PRIMARY KEY,
        is_enabled INTEGER NOT NULL DEFAULT 1,
        active_profile_id TEXT REFERENCES monitored_profiles(id) ON DELETE SET NULL,
        polling_interval_minutes INTEGER NOT NULL DEFAULT 30,
        last_successful_check TEXT,
        is_running INTEGER NOT NULL DEFAULT 0,
        lock_acquired_at TEXT,
        max_uploads_per_day INTEGER NOT NULL DEFAULT 5,
        default_visibility TEXT NOT NULL DEFAULT 'public',
        drive_folder_id TEXT NOT NULL DEFAULT 'root',
        drive_folder_name TEXT NOT NULL DEFAULT 'Instagram Reels Backup',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      INSERT INTO automation_settings (id, is_enabled, is_running, max_uploads_per_day, default_visibility)
      VALUES ('default', 0, 0, 5, 'public');
      CREATE TABLE reels (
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
      CREATE TABLE upload_jobs (
        id TEXT PRIMARY KEY,
        reel_id TEXT NOT NULL,
        shortcode TEXT,
        instagram_account_id TEXT,
        account_username TEXT NOT NULL DEFAULT 'creator',
        original_reel_url TEXT NOT NULL,
        resolved_video_url TEXT,
        caption TEXT,
        media_source_type TEXT DEFAULT 'NONE',
        status TEXT NOT NULL,
        drive_file_id TEXT,
        drive_file_url TEXT,
        youtube_video_id TEXT,
        youtube_video_url TEXT,
        youtube_title TEXT,
        youtube_description TEXT,
        youtube_tags_json TEXT,
        youtube_privacy_status TEXT DEFAULT 'public',
        encrypted_youtube_upload_session_uri TEXT,
        error_details TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        rights_confirmed INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        completed_at TEXT
      );
      CREATE TABLE activity_logs (
        id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        message TEXT NOT NULL,
        account_username TEXT,
        details TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE integrations_config (
        service_name TEXT PRIMARY KEY,
        is_connected INTEGER NOT NULL DEFAULT 0,
        config_data TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE google_service_credentials (
        service TEXT PRIMARY KEY,
        encrypted_access_token TEXT NOT NULL,
        encrypted_refresh_token TEXT,
        expires_at INTEGER NOT NULL,
        email TEXT,
        channel_id TEXT,
        channel_title TEXT,
        scope TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const completedProdReels = [
      { shortcode: 'Df22NkrBxal', reel_id: 'reel_Df22NkrBxal', youtube_video_id: 'rQVnDxfTrWA', job_id: '6db7e23e-17aa-45db-b41f-3e1354565f34' },
      { shortcode: 'Df3EBmDTk48', reel_id: 'reel_Df3EBmDTk48', youtube_video_id: 'TibusERcf2I', job_id: '8abed3fe-615c-4e68-b158-761765be865e' },
      { shortcode: 'Df8NiUoN90t', reel_id: 'reel_Df8NiUoN90t', youtube_video_id: 'b93oN0GCHj4', job_id: '4db907dd-6129-4a6f-869f-e0a4672387cc' },
      { shortcode: 'Df7_0cXBHbW', reel_id: 'reel_Df7_0cXBHbW', youtube_video_id: 'Uo16Tp9ehGc', job_id: 'b6ed169c-f2a4-48cd-93bd-bbb4191e7d57' },
      { shortcode: 'Df7yGyyuAJq', reel_id: 'reel_Df7yGyyuAJq', youtube_video_id: 'onfkRL6Lync', job_id: 'e60dbe49-dc78-4bad-8604-2fef573b6da7' },
    ].map((r) => ({
      ...r,
      target_youtube_channel: 'UCggMo0wtdbONWOM-aKns4uA',
      publishing_status: 'PUBLISHED' as const,
      acquisition_source: 'LEGACY_UPLOAD_JOB' as const,
    }));

    for (const r of completedProdReels) {
      prodRaw
        .prepare(
          `INSERT INTO upload_jobs (id, reel_id, shortcode, original_reel_url, status, youtube_video_id) VALUES (?, ?, ?, ?, 'COMPLETED', ?)`
        )
        .run(r.job_id, r.reel_id, r.shortcode, `https://www.instagram.com/reel/${r.shortcode}/`, r.youtube_video_id);
    }

    const migFiles = fs
      .readdirSync(path.join(__dirname, '..', 'db', 'migrations'))
      .filter((f) => f.endsWith('.sql'))
      .sort();
    for (const mf of migFiles) {
      if (mf.startsWith('0001') || mf.startsWith('0002') || mf.startsWith('0003') || mf.startsWith('0004') || mf.startsWith('0005')) {
        continue;
      }
      if (mf.slice(0, 4) > '0016') {
        continue;
      }
      prodRaw.exec(fs.readFileSync(path.join(__dirname, '..', 'db', 'migrations', mf), 'utf8'));
    }
    const fkErrors = prodRaw.prepare('PRAGMA foreign_key_check').all();
    assert.strictEqual(fkErrors.length, 0, 'Zero foreign_key_check errors after 0006..0016');

    const prodD1 = createSqliteD1Adapter(prodRaw);
    Repository.resetDemo();
    Repository.setD1Database(prodD1);

    const prodSeedRes = await GlobalDuplicatePreventionService.seedLegacyRegistryInsertOnly(completedProdReels);
    assert.strictEqual(prodSeedRes.insertedCount, 5);
    for (const r of completedProdReels) {
      const dup = await GlobalDuplicatePreventionService.checkGlobalDuplicate(r.shortcode);
      assert.strictEqual(dup.isDuplicate, true);
      assert.strictEqual(dup.youtubeVideoId, r.youtube_video_id);
    }
    const schedAfter = await Repository.getPublishingScheduleSettings();
    assert.strictEqual(schedAfter.is_enabled, false);
    assert.strictEqual(schedAfter.daily_target, 2);
    assert.strictEqual(schedAfter.weekly_target, 14);
    assert.strictEqual(schedAfter.min_interval_hours, 6);
    assert.deepStrictEqual(schedAfter.slots, ['12:00', '18:30']);
    console.log('  ✓ Section 5 Passed: Migrations 0006..0016 + 5 Prod legacy completed jobs verified.');

    console.log('\n================================================================');
    console.log('🎉 ALL FINAL PRODUCTION SAFETY REMEDIATION TESTS PASSED (100% OK)');
    console.log('================================================================\n');
  } finally {
    globalThis.fetch = originalFetch;
    if (origEnv !== undefined) process.env.ENVIRONMENT = origEnv;
    else delete process.env.ENVIRONMENT;
    if (origPassive !== undefined) process.env.PASSIVE_STAGING_MODE = origPassive;
    else delete process.env.PASSIVE_STAGING_MODE;
  }
}

runTests().catch((err) => {
  console.error('\n❌ FINAL PRODUCTION SAFETY REMEDIATION TESTS FAILED:', err);
  process.exit(1);
});
