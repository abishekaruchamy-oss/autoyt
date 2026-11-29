/**
 * AutoShorts Phase 8 — Combined Multi-Source Ingestion & Orchestration Test Suite
 *
 * Covers all 20 verification categories cleanly with deterministic mocks and in-memory state:
 * 1.  Drive FIFO ordering by createdTime + deterministic file ID tie-breaking
 * 2.  Drive duplicate & cross-source duplicate prevention
 * 3.  Drive missing/deleted/moved/oversize/invalid MIME handling & FIFO advancement
 * 4.  Reel URL normalization, host whitelist & spoofed/invalid URL rejection
 * 5.  Direct Reel URL SSRF / private IP / 3xx redirect validation
 * 6.  Rights confirmation enforcement & provenance
 * 7.  Unauthenticated Instagram extraction honest failure & 5-stage reporting (no false success)
 * 8.  Creator-authorized direct media path + explicit acquisition provider selection
 * 9.  Submission idempotency (idempotencyKey + canonical shortcode reuse)
 * 10. Profile monitoring registration, domain whitelist & validation
 * 11. New Reel discovery deduplication across webhook dataset ingestion
 * 12. Historical backfill cursor persistence & resume behavior across failures
 * 13. Apify $5/month hard budget cap enforcement (monitoring, backfill, & URL recovery)
 * 14. Pause / resume isolation for profile monitoring & publishing schedule
 * 15. Cross-source duplicate detection & UnifiedIngestionJob normalization
 * 16. Concurrency lock / atomic lease behavior
 * 17. Zero-local-SSD static & runtime verification
 * 18. Retry & reconciliation safety (AMBIGUOUS / RECONCILIATION_REQUIRED blocks blind retry)
 * 19. Dashboard metrics completeness (all 11 items) & API auth boundary checks
 * 20. Schedule, visibility & paused-state safety invariants
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { Repository } from '../src/server/db/repository';
import { DriveFifoQueueService } from '../src/server/queue/DriveFifoQueueService';
import { MediaResolver, extractReelShortcode } from '../src/server/media/MediaResolver';
import {
  isValidPublicMediaUrl,
  probeUpstreamVideoStream,
  verifyMp4ContainerSignature,
  MAX_PERMITTED_MEDIA_BYTES,
} from '../src/server/media/streamValidation';
import { PipelineService } from '../src/server/services/pipelineService';
import { InstagramSourceService } from '../src/server/services/instagramSourceService';
import { NewReelMonitorService } from '../src/server/services/newReelMonitorService';
import { HistoricalBackfillService } from '../src/server/services/historicalBackfillService';
import { ApifyMediaStreamingService } from '../src/server/services/apifyMediaStreamingService';
import {
  UnifiedIngestionService,
  buildSubmissionStageSummary,
} from '../src/server/ingestion/unifiedIngestion';
import { DriveShortsSchedulerService } from '../src/server/queue/DriveShortsSchedulerService';
import { GlobalDuplicatePreventionService } from '../src/server/services/globalDuplicatePreventionService';
import { encryptToken } from '../src/lib/crypto';
import {
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  createSessionToken,
} from '../src/lib/auth';
import { GET as getDashboardApi } from '../src/app/api/dashboard/route';
import { POST as postSubmitReelApi } from '../src/app/api/reels/submit/route';
import { GET as getHealthApi } from '../src/app/api/health/route';

let passed = 0;

function check(condition: boolean, message: string): void {
  assert.ok(condition, message);
  passed++;
  console.log(`  ✓ PASS: ${message}`);
}

async function runTests(): Promise<void> {
  process.env.ENVIRONMENT = 'staging';
  process.env.PASSIVE_STAGING_MODE = 'true';
  process.env.ADMIN_ACCESS_KEY = 'phase8-test-admin-secret-key';
  process.env.ADMIN_SESSION_SECRET = 'phase8-test-session-secret-32chars-minimum';
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  console.log('================================================================');
  console.log('PHASE 8 — COMBINED MULTI-SOURCE INGESTION ACCEPTANCE SUITE');
  console.log('================================================================\n');

  // Ensure clean demo store without DB side effects
  Repository.resetDemo();

  // ---------------------------------------------------------------------------
  // 1 & 2: Drive FIFO ordering + oversize/invalid MIME rejection + cross-source dedup
  // ---------------------------------------------------------------------------
  console.log('--- [1-3] Drive FIFO Ordering, Validation & Missing/Moved Recovery ---');
  await GlobalDuplicatePreventionService.recordSuccessfulPublication({
    shortcode: 'AlreadyPub01',
    youtubeVideoId: 'yt_already_pub_1',
    youtubeVideoUrl: 'https://youtube.com/shorts/yt_already_pub_1',
  });

  const driveFiles = [
    {
      id: 'drv_b',
      name: 'second_oldest.mp4',
      size: '5242880',
      mimeType: 'video/mp4',
      createdTime: '2026-11-25T10:00:00.000Z',
    },
    {
      id: 'drv_a_tie2',
      name: 'tie_2.mp4',
      size: '4000000',
      mimeType: 'video/mp4',
      createdTime: '2026-11-25T08:00:00.000Z',
    },
    {
      id: 'drv_a_tie1',
      name: 'tie_1.mp4',
      size: '4000000',
      mimeType: 'video/mp4',
      createdTime: '2026-11-25T08:00:00.000Z',
    },
    {
      id: 'drv_huge',
      name: 'too_big.mp4',
      size: String(MAX_PERMITTED_MEDIA_BYTES + 1024),
      mimeType: 'video/mp4',
      createdTime: '2026-11-25T09:00:00.000Z',
    },
    {
      id: 'drv_pub_dup',
      name: 'reel_AlreadyPub01_creator.mp4',
      size: '2000000',
      mimeType: 'video/mp4',
      createdTime: '2026-11-25T09:30:00.000Z',
    },
  ];

  const syncRes = await DriveFifoQueueService.syncDriveFolderToQueue('folder-fifo-p8', 'tok-drive', {
    fetchFn: (async () =>
      new Response(JSON.stringify({ files: driveFiles }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });

  check(syncRes.newlyAdded === 3, 'Drive sync queued exactly 3 eligible non-duplicate videos');
  check(syncRes.rejectedCount === 1, 'Drive sync rejected 1 video exceeding 256 MiB ceiling');
  check(syncRes.skippedDuplicatesCount === 1, 'Drive sync skipped 1 cross-source already-published shortcode');

  const firstFifo = await DriveFifoQueueService.getNextPendingVideo();
  check(firstFifo?.drive_file_id === 'drv_a_tie1', 'Drive FIFO tie-broken deterministically (drv_a_tie1 first)');

  // ---------------------------------------------------------------------------
  // 3 & 16: Missing/Moved Drive File Recovery & Lease Safety
  // ---------------------------------------------------------------------------
  const lease1 = await DriveFifoQueueService.acquireVideoLease('drv_a_tie1');
  check(Boolean(lease1.acquired && lease1.leaseToken), 'Atomic lease acquired for drv_a_tie1');
  const concurrentLease = await DriveFifoQueueService.acquireVideoLease('drv_a_tie1');
  check(!concurrentLease.acquired, 'Concurrent lease acquisition on active Drive item rejected');

  const checkMoved = await DriveFifoQueueService.validateDriveFileForExecution(
    firstFifo!,
    'tok-drive',
    {
      expectedFolderId: 'folder-fifo-p8',
      fetchFn: (async () =>
        new Response(
          JSON.stringify({
            id: 'drv_a_tie1',
            name: 'tie_1.mp4',
            size: '4000000',
            mimeType: 'video/mp4',
            trashed: false,
            parents: ['other-folder-id'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )) as typeof fetch,
    }
  );
  check(!checkMoved.valid && checkMoved.permanent && checkMoved.code === 'DRIVE_FILE_MISSING_OR_MOVED', 'Detected Drive file moved out of expected backup folder');

  const check404 = await DriveFifoQueueService.validateDriveFileForExecution(
    firstFifo!,
    'tok-drive',
    {
      expectedFolderId: 'folder-fifo-p8',
      fetchFn: (async () => new Response('Not Found', { status: 404 })) as typeof fetch,
    }
  );
  check(!check404.valid && check404.permanent && check404.code === 'DRIVE_FILE_MISSING_OR_MOVED', 'Detected deleted Drive file (HTTP 404)');

  const skippedOk = await DriveFifoQueueService.skipQueueItemAndReleaseLease(
    'drv_a_tie1',
    checkMoved.reason,
    lease1.leaseToken
  );
  check(skippedOk, 'Skipped moved/missing Drive item and released execution lease');
  const nextAfterSkip = await DriveFifoQueueService.getNextPendingVideo();
  check(nextAfterSkip?.drive_file_id === 'drv_a_tie2', 'FIFO cleanly advanced to drv_a_tie2 after permanent skip');

  // Reconcile missing pending item during folder sync
  const syncAfterDelete = await DriveFifoQueueService.syncDriveFolderToQueue('folder-fifo-p8', 'tok-drive', {
    reconcileMissingPending: true,
    fetchFn: (async () =>
      new Response(JSON.stringify({ files: [driveFiles[0]] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })) as typeof fetch,
  });
  check(syncAfterDelete.prunedMissingCount === 1, 'Folder re-sync marked missing PENDING item (drv_a_tie2) as SKIPPED');

  // ---------------------------------------------------------------------------
  // 4 & 5: URL Normalization, Host Whitelist & SSRF Redirect Protection
  // ---------------------------------------------------------------------------
  console.log('\n--- [4-5] URL Normalization & SSRF Redirect Validation ---');
  check(extractReelShortcode('https://www.instagram.com/reel/Df22NkrBxal/?igsh=abc123').shortcode === 'Df22NkrBxal', 'Normalized /reel/ URL and stripped tracking query');
  check(extractReelShortcode('https://instagram.com/reels/Df22NkrBxal/').shortcode === 'Df22NkrBxal', 'Accepted /reels/ variant');
  check(extractReelShortcode('https://www.instagram.com/p/Df22NkrBxal/').shortcode === 'Df22NkrBxal', 'Accepted /p/ variant');
  check(!extractReelShortcode('https://evil-instagram.com/reel/Df22NkrBxal/').isValid, 'Rejected lookalike evil-instagram.com host');
  check(!extractReelShortcode('https://instagram.com.attacker.tld/reel/Df22NkrBxal/').isValid, 'Rejected subdomain-spoofed instagram.com.attacker.tld');
  check(!extractReelShortcode('https://instagram.com@evil.com/reel/Df22NkrBxal/').isValid, 'Rejected userinfo @ spoofing URL');
  check(!extractReelShortcode('not-a-valid-url').isValid, 'Rejected non-URL slug');

  check(!isValidPublicMediaUrl('http://169.254.169.254/latest/meta-data/').isValid, 'Blocked cloud metadata IP');
  check(!isValidPublicMediaUrl('http://10.0.0.1/video.mp4').isValid, 'Blocked RFC1918 IP');

  // Mock fetch to simulate 302 redirect to link-local metadata IP
  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async (input: string | URL | Request) => {
      const u = input.toString();
      if (u.startsWith('https://cdn.example.com/redir.mp4')) {
        return new Response(null, {
          status: 302,
          headers: { Location: 'http://169.254.169.254/latest/meta-data/' },
        });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    await assert.rejects(
      () => probeUpstreamVideoStream('https://cdn.example.com/redir.mp4'),
      /SSRF Security rejection/
    );
    check(true, 'Blocked 302 HTTP redirect toward 169.254.169.254 metadata endpoint');

    await assert.rejects(
      () => verifyMp4ContainerSignature('https://cdn.example.com/redir.mp4'),
      /SSRF Security rejection/
    );
    check(true, 'Blocked 302 redirect inside MP4 header signature probe');
  } finally {
    globalThis.fetch = origFetch;
  }

  // ---------------------------------------------------------------------------
  // 6, 7, 8, 9: Rights Enforcement, Honest Blocked Extraction, Explicit Provider, Idempotency
  // ---------------------------------------------------------------------------
  console.log('\n--- [6-9] Rights Policy, Honest Stage Reporting, Explicit Provider & Idempotency ---');
  await Repository.saveRightsDeclaration({
    operatorIdentity: 'phase8-test',
    policyVersion: '1.0.0',
    status: 'REVOKED',
  });

  await assert.rejects(
    () =>
      PipelineService.processSubmission({
        reelUrl: 'https://www.instagram.com/reel/NoRights123/',
        confirmedRights: false,
      }),
    /rights confirmation is required/i
  );
  check(true, 'Enforced copyright/rights confirmation when standing policy revoked and checkbox false');

  await Repository.saveRightsDeclaration({
    operatorIdentity: 'phase8-test',
    policyVersion: '1.0.0',
    status: 'ACTIVE',
  });

  // Explicit provider fails closed honestly when credentials/service unavailable
  const explicitMissing = await MediaResolver.resolveReel('https://www.instagram.com/reel/GatedReel01/', {
    acquisitionProvider: 'EXTERNAL_CLOUD_RESOLVER',
  });
  check(
    !explicitMissing.success && explicitMissing.status === 'WAITING_FOR_AUTHORIZED_MEDIA',
    'Explicit EXTERNAL_CLOUD_RESOLVER failed closed without fabricating success when unconfigured'
  );

  // Honest blocked IG public extraction staging
  const blockedJob = await Repository.addUploadJob({
    reel_id: 'reel_BlockedTest1',
    shortcode: 'BlockedTest1',
    original_reel_url: 'https://www.instagram.com/reel/BlockedTest1/',
    caption: 'Reel #BlockedTest1',
    account_username: 'creator',
    status: 'WAITING_FOR_AUTHORIZED_MEDIA',
    rights_confirmed: true,
    media_source_type: 'PUBLIC_IG_NATIVE',
    resolved_provider: 'PUBLIC_PROBE',
    error_details: '[LOGIN_GATED] Instagram session authentication required.',
  });
  const blockedSummary = buildSubmissionStageSummary(blockedJob);
  check(
    blockedSummary.urlAccepted &&
      !blockedSummary.mediaRetrieved &&
      !blockedSummary.videoArchived &&
      blockedSummary.requiresManualAction,
    'Honest stage summary distinguishes accepted/checked URL from blocked raw media retrieval'
  );

  // Explicit CREATOR_AUTHORIZED_URL + sandbox archival + idempotency key test
  const creatorJob1 = await PipelineService.processSubmission(
    {
      reelUrl: 'https://www.instagram.com/reel/CreatorAuth1/',
      directVideoUrl: 'https://cdn.example.com/authorized_creator.mp4',
      acquisitionProvider: 'CREATOR_AUTHORIZED_URL',
      idempotencyKey: 'idem-key-creator-001',
      confirmedRights: true,
    },
    { sandbox: true, mockStream: true }
  );
  // Schedule is paused (default is_enabled=0), so sandbox holds cleanly in MEDIA_AVAILABLE or completes in sandbox
  const creatorJob2 = await PipelineService.processSubmission(
    {
      reelUrl: 'https://www.instagram.com/reel/CreatorAuth1/',
      directVideoUrl: 'https://cdn.example.com/authorized_creator.mp4',
      acquisitionProvider: 'CREATOR_AUTHORIZED_URL',
      idempotencyKey: 'idem-key-creator-001',
      confirmedRights: true,
    },
    { sandbox: true, mockStream: true }
  );
  check(creatorJob1.id === creatorJob2.id, 'Submission idempotencyKey returns existing job without creating duplicate row');

  // ---------------------------------------------------------------------------
  // 10, 11, 12, 13, 14: Profile Monitoring, Dataset Dedup, Backfill Cursor, $5 Cap, Pause/Resume
  // ---------------------------------------------------------------------------
  console.log('\n--- [10-14] Profile Monitoring, Dataset Dedup, Backfill Cursor & $5/mo Budget Cap ---');
  await assert.rejects(
    () => InstagramSourceService.createSource({ profileUrlOrUsername: 'https://evil-instagram.com/baduser' }),
    /Invalid Instagram/
  );
  check(true, 'Rejected spoofed Instagram domain on source creation');

  await assert.rejects(
    () => InstagramSourceService.createSource({ profileUrlOrUsername: 'https://www.instagram.com/reel/' }),
    /Invalid Instagram/
  );
  check(true, 'Rejected reserved Instagram route path /reel/ as profile username');

  const apifyAcc: any = {
    id: 'apify_p8_1',
    account_name: 'Phase8 Budget Account',
    encrypted_api_token: encryptToken('apify_api_phase8_dummy_token_only'),
    plan_type: 'free',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 0.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  await Repository.addApifyAccount(apifyAcc);

  const validSource = await InstagramSourceService.createSource({
    profileUrlOrUsername: 'https://www.instagram.com/tech_creator_pub/',
    assignedApifyAccountId: apifyAcc.id,
    monitoringFrequencyHours: 6,
    maxBatchSize: 25,
  });
  check(validSource.username === 'tech_creator_pub', 'Created validated public Instagram monitoring source');

  // Dataset ingestion deduplication (including cross-source AlreadyPub01 + in-batch dupe)
  const discoveryRes = await NewReelMonitorService.processDatasetItems(
    [
      {
        id: 'm1',
        shortcode: 'MonReel0001',
        url: 'https://www.instagram.com/reel/MonReel0001/',
        videoUrl: 'https://scontent.xx.fbcdn.net/v/video1.mp4',
        duration: 22,
        caption: 'New public tech reel',
        timestamp: new Date().toISOString(),
      },
      {
        id: 'm2',
        shortcode: 'AlreadyPub01',
        url: 'https://www.instagram.com/reel/AlreadyPub01/',
        videoUrl: 'https://scontent.xx.fbcdn.net/v/video2.mp4',
        duration: 18,
      },
      {
        id: 'm1_dup',
        shortcode: 'MonReel0001',
        url: 'https://www.instagram.com/reel/MonReel0001/',
        videoUrl: 'https://scontent.xx.fbcdn.net/v/video1.mp4',
        duration: 22,
      },
    ],
    {
      source: validSource,
      apifyAccountId: apifyAcc.id,
      runId: 'run_p8_1',
      datasetId: 'ds_p8_1',
    }
  );
  check(discoveryRes.newlyDiscoveredCount === 1, 'Ingested exactly 1 unique new Reel from Apify dataset');
  check(discoveryRes.alreadyExistedCount === 2, 'Blocked 2 duplicates (1 cross-source published, 1 intra-batch duplicate)');

  // Cross-source dedup check via UnifiedIngestionService
  const crossDupMon = await UnifiedIngestionService.checkCrossSourceDuplicate({
    reelUrlOrShortcode: 'https://www.instagram.com/reel/MonReel0001/?utm_source=ig_web_copy_link',
  });
  check(crossDupMon.isDuplicate, 'UnifiedIngestionService caught cross-source duplicate for MonReel0001 discovered by monitor');

  // Backfill cursor failure & resume preservation
  await Repository.saveHistoricalBackfillCursor({
    source_id: validSource.id,
    cursor_position: 'cursor_tok_42',
    last_scraped_timestamp: '2026-10-01T00:00:00.000Z',
    oldest_timestamp_reached: '2026-09-15T00:00:00.000Z',
    status: 'FAILED',
    batch_size: 50,
    total_discovered_count: 12,
    total_archived_count: 10,
    current_batch_count: 1,
    max_cost_limit_usd: 5.0,
    accumulated_cost_usd: 0.5,
    last_error: 'Simulated transient timeout',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  await HistoricalBackfillService.pauseBackfill(validSource.id);
  const pausedCursor = await Repository.getHistoricalBackfillCursor(validSource.id);
  check(pausedCursor?.status === 'PAUSED' && pausedCursor.cursor_position === 'cursor_tok_42', 'Backfill pause preserved cursor position');
  await HistoricalBackfillService.resumeBackfill(validSource.id);
  const resumedCursor = await Repository.getHistoricalBackfillCursor(validSource.id);
  check(resumedCursor?.status === 'IDLE' && resumedCursor.cursor_position === 'cursor_tok_42', 'Backfill resume preserved cursor position and cleared error');

  // Pause monitoring source check via runDueMonitoringPolls
  await InstagramSourceService.updateSource(validSource.id, { is_monitoring_enabled: false });
  const pollPaused = await NewReelMonitorService.runDueMonitoringPolls();
  check(pollPaused.triggered === 0 && pollPaused.skippedPausedOrRecent === 1, 'Paused profile monitoring source triggered 0 runs');

  // $5.00/mo hard budget ceiling enforcement across monitoring + URL recovery
  await InstagramSourceService.updateSource(validSource.id, { is_monitoring_enabled: true });
  await Repository.recordApifyUsage({
    id: 'usage_p8_cap',
    apify_account_id: apifyAcc.id,
    run_id: 'run_budget_exhaust',
    actor_id: 'apify/instagram-scraper',
    workflow_type: 'HISTORICAL_BACKFILL',
    charge_usd: 5.0,
    dataset_items_count: 100,
    recorded_at: new Date().toISOString(),
  });

  let apifyNetworkCalled = false;
  const guardMockFetch = (async () => {
    apifyNetworkCalled = true;
    return new Response('{}', { status: 200 });
  }) as typeof fetch;

  const overBudgetMonitor = await NewReelMonitorService.triggerMonitoringRun(validSource.id, {
    fetchFn: guardMockFetch,
  });
  check(!overBudgetMonitor.success && !apifyNetworkCalled, 'Monitoring fail-closed blocked Apify network call at $5.00/mo limit');

  const overBudgetRecover = await ApifyMediaStreamingService.recoverFreshCdnUrl(
    'MonReel0001',
    validSource,
    apifyAcc,
    guardMockFetch
  );
  check(!overBudgetRecover.success && !apifyNetworkCalled, 'URL recovery fail-closed blocked Apify network call at $5.00/mo limit');

  // ---------------------------------------------------------------------------
  // 15, 17, 18, 19, 20: Unified Dashboard Telemetry, Zero SSD, Recon Safety, Auth & Schedule
  // ---------------------------------------------------------------------------
  console.log('\n--- [15, 17-20] Unified Telemetry, Recon Lock, Zero SSD, Auth & Schedule Invariants ---');

  // Reconciliation lock blocks blind Drive queue retry
  await Repository.addDriveQueueItem({
    id: 'dq_recon_1',
    drive_file_id: 'drv_recon_file',
    drive_filename: 'ambig_short.mp4',
    drive_created_time: '2026-11-26T00:00:00.000Z',
    mime_type: 'video/mp4',
    size_bytes: 123456,
    position: 99,
    queue_status: 'FAILED',
    retry_count: 1,
    max_retries: 3,
    error_details: 'RECONCILIATION_REQUIRED: Simulated ambiguous upload session',
    discovered_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const blindRetryRes = await DriveFifoQueueService.retryFailedItem('drv_recon_file');
  check(!blindRetryRes.success && blindRetryRes.retriedCount === 0, 'Blind retry blocked for RECONCILIATION_REQUIRED Drive item');

  // Unified Ingestion Overview completeness (all 11 required Dashboard elements)
  const overview = await UnifiedIngestionService.getOverview();
  check(overview.sources.driveFifo.total >= 4, 'Overview reports Drive FIFO queue metrics');
  check(overview.sources.directUrl.total >= 1, 'Overview reports Direct Reel URL metrics');
  check(overview.sources.profileMonitoring.configuredSources >= 1, 'Overview reports Profile Monitoring metrics');
  check(overview.stages.published >= 0 && overview.stages.waitingMedia >= 1, 'Overview reports processing stage & waiting counts');
  check(overview.duplicates.totalDetected >= 1, 'Overview reports duplicate detection metrics');
  check(overview.failuresAndRetries.failedCount >= 1 || overview.failuresAndRetries.ambiguousCount >= 1, 'Overview reports failed/ambiguous counts');
  check(overview.rights.standingActive && overview.rights.policyVersion === '1.0.0', 'Overview reports rights confirmation provenance');
  check(overview.apifyBudget.hardMonthlyCeilingUsd === 5 && overview.apifyBudget.monthlySpentUsd === 5 && overview.apifyBudget.monthlyRemainingUsd === 0 && overview.apifyBudget.budgetExhausted, 'Overview reports exact Apify monthly spend ($5.00) and $0.00 remaining');
  check(overview.jobs.some((j) => j.sourceType === 'DRIVE_FIFO') && overview.jobs.some((j) => j.sourceType === 'DIRECT_REEL_URL') && overview.jobs.some((j) => j.sourceType === 'PROFILE_MONITOR'), 'Unified job list normalizes all 3 ingestion sources');

  // Schedule & Paused-state invariants
  const sched = await Repository.getPublishingScheduleSettings();
  check(!sched.is_enabled && sched.daily_target === 2 && sched.timezone === 'Asia/Kolkata' && sched.slots.join(',') === '12:00,18:30' && sched.min_interval_hours === 6 && sched.weekly_target === 14, 'Schedule invariants preserved (paused, Asia/Kolkata, 12:00 & 18:30, 2/day, 6h, 14/week)');
  const slotEval = DriveShortsSchedulerService.evaluateSlotDue(Date.now(), 0, sched);
  check(!slotEval.isDue && slotEval.reason === 'PAUSED', 'Scheduler stays idle while publishing is paused');

  // API Auth boundary checks (unauthenticated dashboard & submit-reel reject with 401; authenticated returns 200 with ingestion; public health leaks nothing)
  const unauthDash = await getDashboardApi(new NextRequest('https://localhost/api/dashboard'));
  check(unauthDash.status === 401, 'Unauthenticated GET /api/dashboard rejected with 401');

  const { token, payload } = createSessionToken(3600);
  const authedDash = await getDashboardApi(
    new NextRequest('https://localhost/api/dashboard', {
      headers: {
        Origin: 'https://localhost',
        Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${payload.csrf}`,
      },
    })
  );
  const authedJson = (await authedDash.json()) as { success?: boolean; metrics?: { ingestion?: { sources?: unknown } } };
  check(authedDash.status === 200 && Boolean(authedJson.success && authedJson.metrics?.ingestion?.sources), 'Authenticated GET /api/dashboard returns 200 with unified ingestion overview');

  const unauthSubmit = await postSubmitReelApi(
    new NextRequest('https://localhost/api/reels/submit', {
      method: 'POST',
      body: JSON.stringify({ reelUrl: 'https://www.instagram.com/reel/Df22NkrBxal/' }),
    })
  );
  check(unauthSubmit.status === 401, 'Unauthenticated POST /api/reels/submit rejected with 401');

  const authedDupSubmit = await postSubmitReelApi(
    new NextRequest('https://localhost/api/reels/submit', {
      method: 'POST',
      headers: {
        Origin: 'https://localhost',
        'Content-Type': 'application/json',
        Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${payload.csrf}`,
        'X-CSRF-Token': payload.csrf,
      },
      body: JSON.stringify({
        reelUrl: 'https://www.instagram.com/reel/AlreadyPub01/?igsh=test',
        confirmedRights: true,
      }),
    })
  );
  const authedDupJson = (await authedDupSubmit.json()) as {
    success?: boolean;
    duplicate?: boolean;
    stageSummary?: { currentStage?: string; published?: boolean };
  };
  check(
    authedDupSubmit.status === 200 && Boolean(authedDupJson.success && authedDupJson.duplicate && authedDupJson.stageSummary?.published),
    'Authenticated POST /api/reels/submit returns duplicate=true and stageSummary on already-published Reel'
  );

  const healthRes = await getHealthApi();
  const healthJson = await healthRes.json();
  check(healthRes.status === 200 && !('ingestion' in healthJson) && !('apifyBudget' in healthJson), 'Public /api/health returns 200 without leaking private ingestion or budget data');

  // Zero-local-SSD verification across ingestion & media modules
  const staticFilesToAudit = [
    'src/server/ingestion/unifiedIngestion.ts',
    'src/server/queue/DriveFifoQueueService.ts',
    'src/server/media/MediaResolver.ts',
    'src/server/media/streamValidation.ts',
    'src/server/services/apifyMediaStreamingService.ts',
  ];
  for (const rel of staticFilesToAudit) {
    const content = fs.readFileSync(path.join(process.cwd(), rel), 'utf8');
    check(
      !/(?:from|require\()\s*['"](?:node:)?(?:child_process|fs)['"]|writeFileSync|createWriteStream/.test(content),
      `Zero-local-disk check clean for ${rel}`
    );
  }

  console.log('\n================================================================');
  console.log(`PHASE 8 TEST SUMMARY: ${passed} ASSERTIONS PASSED, 0 FAILED`);
  console.log('================================================================');
}

runTests().catch((err) => {
  console.error('Phase 8 test suite failed:', err);
  process.exit(1);
});
