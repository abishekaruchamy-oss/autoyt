/**
 * tests/phase11e-ingestion-and-rights.test.ts
 *
 * AUTOSHORTS PHASE 11E — OFFLINE RELIABILITY, RIGHTS ENFORCEMENT, ATOMIC BUDGET &
 * BOUNDED STREAMING VERIFICATION SUITE
 *
 * Strictly offline (mocked HTTP + in-memory SQLite D1). Zero live scraping,
 * zero real Apify calls, zero YouTube uploads, zero Production writes.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { evaluatePerReelRights } from '../src/server/services/rightsPolicyService';
import { PipelineService } from '../src/server/services/pipelineService';
import { NewReelMonitorService } from '../src/server/services/newReelMonitorService';
import { ApifyReelFallbackProvider } from '../src/server/media/apifyFallbackProvider';
import { ApifyMediaStreamingService } from '../src/server/services/apifyMediaStreamingService';
import { BulkQueueService } from '../src/server/queue/BulkQueueService';
import { SequentialSchedulerService } from '../src/server/queue/SequentialSchedulerService';
import { InstagramBackfillService } from '../src/server/backfill/InstagramBackfillService';
import { StandardPublicWebAdapter } from '../src/server/monitoring/adapter';
import {
  canExecutePublicCircuitD1,
  computeBoundedRetryBackoffMs,
  publicResolverCircuitBreaker,
  recordPublicCircuitFailureD1,
  recordPublicCircuitSuccessD1,
} from '../src/server/media/rateLimiter';
import { readBoundedText, MAX_PERMITTED_HTML_BYTES } from '../src/server/media/streamValidation';
import { MAX_RAM_MUX_BYTES, inspectMp4TracksFromBytes } from '../src/server/media/mp4Inspector';
import { YouTubeService } from '../src/server/services/youtubeService';
import { UnifiedIngestionService, buildSubmissionStageSummary } from '../src/server/ingestion/unifiedIngestion';
import { StandardPublicProbeProvider } from '../src/server/media/MediaResolver';
import { formatHumanReadableJobError } from '../src/lib/utils';
import { encryptToken } from '../src/lib/crypto';
import { NextRequest } from 'next/server';
import { POST as rightsDecisionPost, GET as rightsDecisionGet } from '../src/app/api/reels/[shortcode]/rights/route';
import { POST as recoverProfilePost } from '../src/app/api/profiles/[id]/recover/route';
import { createSessionToken, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../src/lib/auth';

let passed = 0;
function check(condition: unknown, label: string): void {
  assert.ok(condition, label);
  passed++;
  console.log(`  ✓ PASS: ${label}`);
}

function makeFreshSqliteD1() {
  const schemaPath = path.join(__dirname, '..', 'db', 'd1-schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec(schemaSql);
  return { rawDb, d1: createSqliteD1Adapter(rawDb) };
}

function makeAdminRequest(
  url: string,
  body?: Record<string, unknown>,
  method: 'POST' | 'GET' = 'POST'
): NextRequest {
  const { token, payload } = createSessionToken();
  const csrf = payload.csrf;
  return new NextRequest(url, {
    method,
    headers: {
      ...(method === 'POST' ? { 'Content-Type': 'application/json', 'x-csrf-token': csrf } : {}),
      Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`,
      Origin: 'http://localhost:3000',
    },
    ...(method === 'POST' ? { body: JSON.stringify(body || {}) } : {}),
  });
}

async function runPhase11ETests() {
  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11E — OFFLINE VERIFICATION TEST SUITE');
  console.log('================================================================\n');

  const prevEnv = process.env.ENVIRONMENT;
  const prevPassive = process.env.PASSIVE_STAGING_MODE;
  const prevAdminSecret = process.env.ADMIN_SESSION_SECRET;
  const prevAdminKey = process.env.ADMIN_ACCESS_KEY;
  process.env.ENVIRONMENT = 'staging';
  process.env.PASSIVE_STAGING_MODE = 'true';
  if (!process.env.ADMIN_SESSION_SECRET) {
    process.env.ADMIN_SESSION_SECRET = 'phase11e_offline_test_secret_at_least_32_chars';
  }
  if (!process.env.ADMIN_ACCESS_KEY) {
    process.env.ADMIN_ACCESS_KEY = 'phase11e_offline_test_access_key';
  }

  try {
    // -------------------------------------------------------------------------
    // 1. Schema Defaults & Migration 0020 Pre-0020 State Backfill Verification
    // -------------------------------------------------------------------------
    console.log('[Section 1] Schema defaults & Migration 0020 pre-existing state backfill...');
    {
      const { rawDb } = makeFreshSqliteD1();
      const cols = rawDb.prepare(`PRAGMA table_info(master_reels)`).all() as Array<{
        name: string;
        dflt_value: string | null;
      }>;
      const rightsConfirmedCol = cols.find((c) => c.name === 'rights_confirmed');
      const rightsStatusCol = cols.find((c) => c.name === 'rights_status');
      check(rightsConfirmedCol?.dflt_value === '0', 'master_reels.rights_confirmed DEFAULT is 0');
      check(
        rightsStatusCol?.dflt_value === "'PENDING_RIGHTS_REVIEW'",
        "master_reels.rights_status DEFAULT is 'PENDING_RIGHTS_REVIEW'"
      );

      // Simulate pre-0020 schema (0018) with login-gated @zackdfilms & 2 master_reels (1 published, 1 unpublished)
      const preDb = new DatabaseSync(':memory:');
      preDb.exec(`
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
        CREATE TABLE instagram_sources (
          id TEXT PRIMARY KEY,
          profile_url TEXT NOT NULL UNIQUE,
          username TEXT NOT NULL,
          display_name TEXT,
          avatar_url TEXT,
          assigned_apify_account_id TEXT,
          scraper_actor_id TEXT DEFAULT 'apify/instagram-scraper',
          scraper_task_id TEXT,
          is_monitoring_enabled INTEGER NOT NULL DEFAULT 0,
          monitoring_frequency_hours INTEGER NOT NULL DEFAULT 12,
          max_batch_size INTEGER NOT NULL DEFAULT 50,
          last_scraped_at TEXT,
          next_scrape_at TEXT,
          last_run_id TEXT,
          last_run_status TEXT,
          last_error TEXT,
          total_reels_discovered INTEGER DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE apify_accounts (
          id TEXT PRIMARY KEY,
          account_name TEXT NOT NULL,
          token_preview TEXT NOT NULL,
          encrypted_api_token TEXT NOT NULL,
          plan_type TEXT DEFAULT 'FREE',
          monthly_budget_usd REAL DEFAULT 5.0,
          current_month_usage_usd REAL DEFAULT 0.0,
          usage_reset_at TEXT,
          is_active INTEGER NOT NULL DEFAULT 1,
          is_default INTEGER NOT NULL DEFAULT 0,
          last_validated_at TEXT,
          last_error TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE master_reels (
          id TEXT PRIMARY KEY,
          shortcode TEXT NOT NULL UNIQUE,
          media_id TEXT,
          source_id TEXT REFERENCES instagram_sources(id) ON DELETE CASCADE,
          source_username TEXT NOT NULL,
          canonical_url TEXT NOT NULL,
          video_url TEXT,
          thumbnail_url TEXT,
          caption TEXT,
          duration_seconds REAL,
          original_published_at TEXT,
          views_count INTEGER DEFAULT 0,
          likes_count INTEGER DEFAULT 0,
          comments_count INTEGER DEFAULT 0,
          discovery_workflow TEXT NOT NULL CHECK (discovery_workflow IN ('NEW_REEL_MONITOR', 'HISTORICAL_BACKFILL', 'MANUAL_SUBMISSION')),
          apify_account_id TEXT REFERENCES apify_accounts(id) ON DELETE SET NULL,
          apify_run_id TEXT,
          apify_dataset_id TEXT,
          acquisition_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (acquisition_status IN ('PENDING', 'STREAMING', 'ARCHIVED', 'URL_EXPIRED', 'FAILED', 'SKIPPED')),
          drive_file_id TEXT,
          drive_file_url TEXT,
          drive_folder_id TEXT,
          publishing_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (publishing_status IN ('PENDING', 'QUEUED', 'PROCESSING', 'PUBLISHED', 'FAILED', 'BLOCKED')),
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
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          ai_youtube_title TEXT,
          ai_youtube_description TEXT,
          ai_hashtags_json TEXT,
          ai_keywords_json TEXT,
          ai_youtube_category TEXT,
          ai_model TEXT,
          ai_generated_at TEXT,
          ai_generation_status TEXT,
          ai_originality_status TEXT,
          publishing_mode TEXT
        );
        CREATE TABLE upload_jobs (
          id TEXT PRIMARY KEY, reel_id TEXT NOT NULL, profile_id TEXT, account_username TEXT NOT NULL,
          caption TEXT, thumbnail_url TEXT, original_reel_url TEXT NOT NULL, shortcode TEXT,
          media_source_type TEXT DEFAULT 'PUBLIC_PROBE', rights_confirmed INTEGER NOT NULL DEFAULT 0,
          drive_file_id TEXT, drive_file_url TEXT, youtube_video_id TEXT, youtube_video_url TEXT,
          status TEXT NOT NULL DEFAULT 'SUBMITTED', error_details TEXT, retry_count INTEGER NOT NULL DEFAULT 0,
          max_retries INTEGER NOT NULL DEFAULT 3, detected_at TEXT, completed_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE bulk_queue_items (
          id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, position INTEGER NOT NULL,
          original_url TEXT NOT NULL, shortcode TEXT NOT NULL, job_id TEXT,
          status TEXT NOT NULL DEFAULT 'PENDING',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE automation_batch_items (
          id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, position INTEGER NOT NULL,
          shortcode TEXT NOT NULL, original_url TEXT NOT NULL, caption TEXT,
          published_at TEXT, job_id TEXT, status TEXT NOT NULL DEFAULT 'PENDING',
          youtube_video_id TEXT, drive_file_id TEXT, error_details TEXT,
          started_at TEXT, completed_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        INSERT INTO instagram_sources (id, profile_url, username) VALUES ('src_1', 'https://www.instagram.com/zackdfilms/', 'zackdfilms');
        INSERT INTO monitored_profiles (id, profile_url, username, display_name, status, status_reason, is_active_source, last_checked_at)
        VALUES ('prof-zackd', 'https://www.instagram.com/zackdfilms/', 'zackdfilms', '@zackdfilms', 'RESTRICTED', 'Login wall encountered when requesting public Instagram page.', 1, '2026-11-29T06:14:57.958Z');
        INSERT INTO master_reels (id, shortcode, source_id, source_username, canonical_url, discovery_workflow, rights_confirmed, acquisition_status, publishing_status, youtube_video_id)
        VALUES ('mr_pub', 'DgAnFm8PZkv', 'src_1', 'zackdfilms', 'https://www.instagram.com/reel/DgAnFm8PZkv/', 'NEW_REEL_MONITOR', 1, 'ARCHIVED', 'PUBLISHED', 'ZHnMCHLUpjc');
        INSERT INTO master_reels (id, shortcode, source_id, source_username, canonical_url, discovery_workflow, rights_confirmed, acquisition_status, publishing_status, youtube_video_id)
        VALUES ('mr_unpub', 'Unpub12345', 'src_1', 'zackdfilms', 'https://www.instagram.com/reel/Unpub12345/', 'NEW_REEL_MONITOR', 1, 'PENDING', 'PENDING', NULL);
      `);
      const m0020 = fs.readFileSync(
        path.join(__dirname, '..', 'db', 'migrations', '0020_phase11e_ingestion_and_rights_hardening.sql'),
        'utf8'
      );
      preDb.exec(m0020);
      const profRow = preDb.prepare(`SELECT account_privacy, provider_access_status, privacy_source FROM monitored_profiles WHERE id = 'prof-zackd'`).get() as any;
      check(
        profRow.account_privacy === 'PUBLIC' &&
          profRow.privacy_source === 'OPERATOR_CONFIRMED' &&
          profRow.provider_access_status === 'LOGIN_GATED',
        'Migration 0020 classifies login-gated @zackdfilms as account_privacy=PUBLIC + provider_access_status=LOGIN_GATED'
      );
      const unpubRow = preDb.prepare(`SELECT rights_confirmed, rights_status FROM master_reels WHERE id = 'mr_unpub'`).get() as any;
      const pubRow = preDb.prepare(`SELECT rights_confirmed, rights_status, rights_evidence, publishing_status, youtube_video_id FROM master_reels WHERE id = 'mr_pub'`).get() as any;
      check(
        unpubRow.rights_confirmed === 0 && unpubRow.rights_status === 'PENDING_RIGHTS_REVIEW',
        'Migration 0020 resets unpublished master_reels from implicit default 1 to PENDING_RIGHTS_REVIEW (0)'
      );
      check(
        pubRow.rights_confirmed === 0 &&
          pubRow.rights_status === 'PENDING_RIGHTS_REVIEW' &&
          pubRow.rights_evidence === null &&
          pubRow.publishing_status === 'PUBLISHED' &&
          pubRow.youtube_video_id === 'ZHnMCHLUpjc',
        'Migration 0020 resets previously-published master_reels without per-Reel evidence to PENDING_RIGHTS_REVIEW while preserving publication data'
      );
      preDb.close();
      rawDb.close();
    }

    // -------------------------------------------------------------------------
    // 2. Per-Reel Rights Policy Default-Deny & Standing Declaration Non-Bypass
    // -------------------------------------------------------------------------
    console.log('\n[Section 2] Default-deny per-Reel rights & standing declaration non-bypass...');
    {
      const { rawDb, d1 } = makeFreshSqliteD1();
      setD1Database(d1);
      Repository.resetDemo();

      check(!evaluatePerReelRights(null).allowed, 'evaluatePerReelRights denies null');
      check(
        !evaluatePerReelRights({ rights_confirmed: true, rights_status: 'PENDING_RIGHTS_REVIEW' }).allowed,
        'evaluatePerReelRights denies PENDING_RIGHTS_REVIEW even if rights_confirmed=true'
      );
      check(
        !evaluatePerReelRights({ rights_confirmed: true, rights_status: 'RIGHTS_REJECTED' }).allowed,
        'evaluatePerReelRights denies RIGHTS_REJECTED'
      );
      check(
        !evaluatePerReelRights({ rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: '' }).allowed,
        'evaluatePerReelRights denies RIGHTS_CONFIRMED without evidence'
      );
      check(
        evaluatePerReelRights({
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
          rights_evidence: 'Written DM permission from @zackdfilms',
        }).allowed,
        'evaluatePerReelRights allows RIGHTS_CONFIRMED with evidence'
      );

      // Activate standing operator rights declaration
      await Repository.saveRightsDeclaration({
        operatorIdentity: 'test-operator',
        declarationText: 'Standing policy test declaration',
      });

      // Unconfirmed direct Reel submission must fail closed EVEN with active standing declaration
      let subErr = '';
      try {
        await PipelineService.processSubmission(
          { reelUrl: 'https://www.instagram.com/reel/CxyzDenied01/' },
          { sandbox: true, mockStream: true }
        );
      } catch (e: any) {
        subErr = e.message;
      }
      check(
        subErr.includes('Compliance requirement') || subErr.includes('rights'),
        'PipelineService.processSubmission blocks unconfirmed Reel despite active standing declaration'
      );

      // BulkQueueService must fail closed without per-batch/per-Reel confirmation
      const bulkBlocked = await BulkQueueService.submitBatch({
        rawUrlsText: 'https://www.instagram.com/reel/BulkDeny001/',
        confirmedRights: false,
      });
      check(bulkBlocked.success === false, 'BulkQueueService refuses unconfirmed batch despite standing declaration');

      // InstagramBackfillService must fail closed without per-Reel confirmation
      const backfillBlocked = await InstagramBackfillService.submitProfile({
        profileUrl: 'https://www.instagram.com/zackdfilms/',
        confirmedRights: false,
      });
      check(
        backfillBlocked.success === false,
        'InstagramBackfillService.submitProfile refuses unconfirmed profile despite standing declaration'
      );

      const apifyAcc = {
        id: 'apify_acc_phase11e_1',
        account_name: 'Primary Mock Apify',
        user_id: 'usr_mock_1',
        username: 'autoshorts_mock',
        encrypted_api_token: encryptToken('apify_api_mock_secret_123456'),
        plan_type: 'FREE' as const,
        monthly_budget_usd: 5.0,
        current_month_usage_usd: 0,
        is_active: true,
        is_default: true,
        connection_status: 'CONNECTED' as const,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await Repository.addApifyAccount(apifyAcc);

      // Create an active InstagramSource & process Apify webhook items -> must default to PENDING_RIGHTS_REVIEW (0)
      const source = {
        id: 'src_phase11e_1',
        profile_url: 'https://www.instagram.com/zackdfilms/',
        username: 'zackdfilms',
        display_name: '@zackdfilms',
        is_monitoring_enabled: false,
        is_backfill_enabled: false,
        monitoring_frequency_hours: 12,
        max_batch_size: 20,
        scraper_actor_id: 'apify/instagram-scraper',
        total_reels_discovered: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await Repository.addInstagramSource(source);

      const discovery = await NewReelMonitorService.processDatasetItems(
        [
          {
            shortcode: 'DiscovDeny1',
            url: 'https://www.instagram.com/reel/DiscovDeny1/',
            videoUrl: 'https://instagram.fna.fbcdn.net/v/video_mock.mp4?oe=6B000000',
            caption: 'Discovered reel without rights confirmation',
          },
        ],
        {
          source,
          apifyAccountId: apifyAcc.id,
          runId: 'run_mock_discover_1',
          datasetId: 'ds_mock_discover_1',
        }
      );
      check(discovery.newlyDiscoveredCount === 1, 'Discovered 1 reel via NewReelMonitorService');
      const discoveredMaster = await Repository.getMasterReelByShortcode('DiscovDeny1');
      check(
        discoveredMaster?.rights_confirmed === false &&
          discoveredMaster?.rights_status === 'PENDING_RIGHTS_REVIEW',
        'NewReelMonitorService stores master_reels with rights_confirmed=false & PENDING_RIGHTS_REVIEW'
      );

      // ApifyReelFallbackProvider must cache master_reels with rights_confirmed=false

      const validMp4Hdr = Buffer.alloc(64);
      validMp4Hdr.writeUInt32BE(32, 0);
      validMp4Hdr.write('ftyp', 4);
      validMp4Hdr.write('mp42', 8);

      const apifyFallbackFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.includes('/runs?')) {
          return new Response(
            JSON.stringify({ data: { id: 'run_fb_1', defaultDatasetId: 'ds_fb_1', status: 'RUNNING' } }),
            { status: 201 }
          );
        }
        if (u.includes('/actor-runs/run_fb_1')) {
          return new Response(
            JSON.stringify({
              data: { id: 'run_fb_1', status: 'SUCCEEDED', defaultDatasetId: 'ds_fb_1', usageTotalUsd: 0.01 },
            }),
            { status: 200 }
          );
        }
        if (u.includes('/datasets/ds_fb_1/items')) {
          return new Response(
            JSON.stringify([
              {
                shortCode: 'FallDeny001',
                url: 'https://www.instagram.com/reel/FallDeny001/',
                videoUrl: 'https://scontent.xx.fbcdn.net/v/fallback_mock.mp4?oe=6B000000',
                ownerUsername: 'zackdfilms',
              },
            ]),
            { status: 200 }
          );
        }
        if (u.includes('scontent.xx.fbcdn.net')) {
          return new Response(validMp4Hdr, {
            status: 206,
            headers: {
              'Content-Type': 'video/mp4',
              'Content-Range': 'bytes 0-63/64',
              'Content-Length': '64',
            },
          });
        }
        return new Response('Not Found', { status: 404 });
      };

      const fbProvider = new ApifyReelFallbackProvider();
      const origGlobalFetch = globalThis.fetch;
      globalThis.fetch = apifyFallbackFetch;
      let fbRes;
      try {
        fbRes = await fbProvider.resolve(
          'https://www.instagram.com/reel/FallDeny001/',
          'FallDeny001',
          {
            fetchFn: apifyFallbackFetch,
            pollDelayMs: 0,
            maxPollMs: 5000,
          }
        );
      } finally {
        globalThis.fetch = origGlobalFetch;
      }
      check(
        fbRes.success === true && fbRes.status === 'MEDIA_AVAILABLE',
        `ApifyReelFallbackProvider resolves mock video URL (${fbRes.status})`
      );
      const fallbackMaster = await Repository.getMasterReelByShortcode('FallDeny001');
      check(
        fallbackMaster?.rights_confirmed === false &&
          fallbackMaster?.rights_status === 'PENDING_RIGHTS_REVIEW',
        'ApifyReelFallbackProvider caches master_reels with default-deny PENDING_RIGHTS_REVIEW'
      );

      // Verify retryJob & publishJobNow & SequentialSchedulerService cannot run on unconfirmed or rejected job
      const unconfirmedJob = await Repository.addUploadJob({
        id: 'job_unconf_1',
        reel_id: 'reel_Unconf001',
        account_username: 'zackdfilms',
        original_reel_url: 'https://www.instagram.com/reel/Unconf001/',
        shortcode: 'Unconf001',
        rights_confirmed: false,
        rights_status: 'PENDING_RIGHTS_REVIEW',
        status: 'FAILED',
        error_details: 'previous error',
        retry_count: 0,
        max_retries: 3,
      });

      let retryErr = '';
      try {
        await PipelineService.retryJob(unconfirmedJob.id);
      } catch (e: any) {
        retryErr = e.message;
      }
      check(
        retryErr.includes('RIGHTS') || retryErr.includes('rights') || retryErr.includes('PENDING_RIGHTS_REVIEW'),
        'PipelineService.retryJob blocks job in PENDING_RIGHTS_REVIEW even with standing declaration'
      );

      // Record explicit RIGHTS_CONFIRMED via admin API endpoint, verify persistence, then test RIGHTS_REJECTED
      const confirmReq = makeAdminRequest('http://localhost:3000/api/reels/Unconf001/rights', {
        decision: 'RIGHTS_CONFIRMED',
        evidence: 'Signed creator license #2026-ZDF-01',
        jobId: unconfirmedJob.id,
      });
      const confirmRes = await rightsDecisionPost(confirmReq, {
        params: Promise.resolve({ shortcode: 'Unconf001' }),
      });
      check(confirmRes.status === 200, 'POST /api/reels/[shortcode]/rights confirms rights with evidence');

      const getRes = await rightsDecisionGet(
        makeAdminRequest('http://localhost:3000/api/reels/Unconf001/rights', undefined, 'GET'),
        { params: Promise.resolve({ shortcode: 'Unconf001' }) }
      );
      const getJson = (await getRes.json()) as any;
      check(
        getJson.rights?.allowed === true &&
          getJson.rights?.status === 'RIGHTS_CONFIRMED' &&
          getJson.rights?.evidence === 'Signed creator license #2026-ZDF-01',
        'GET /api/reels/[shortcode]/rights returns persisted rights audit trail'
      );

      // Reject rights and confirm publishJobNow fails closed (when manual_publish_enabled=1)
      await Repository.setManualPublishingAuthorization(true, {
        reason: 'Phase 11E test: verify per-Reel RIGHTS_REJECTED gate even when manual publish is authorized',
      });
      await Repository.updateUploadJob(unconfirmedJob.id, {
        drive_file_id: 'drv_test_1',
        ai_generation_status: 'COMPLETED',
        ai_originality_status: 'PASSED',
        ai_youtube_title: 'Unique Test Title',
        ai_youtube_description: 'Unique Test Description',
      });
      await Repository.setReelRightsDecision({
        shortcode: 'Unconf001',
        jobId: unconfirmedJob.id,
        decision: 'RIGHTS_REJECTED',
        operatorIdentity: 'reviewer-1',
        evidence: 'Operator rejected test item',
      });

      let pubErr = '';
      try {
        await PipelineService.publishJobNow(unconfirmedJob.id, { confirmed: true, visibility: 'private' });
      } catch (e: any) {
        pubErr = e.message;
      }
      check(
        pubErr.includes('RIGHTS_REJECTED') || pubErr.includes('rejected'),
        `PipelineService.publishJobNow blocks RIGHTS_REJECTED Reel (err: ${pubErr})`
      );

      // SequentialSchedulerService refuses batch item whose job/reel lacks per-Reel rights approval
      const batch = await Repository.createAutomationBatch({
        profile_id: 'prof_sched_test',
        account_username: 'zackdfilms',
        target_count: 1,
      });
      await Repository.updateAutomationBatch(batch.batch_id, { batch_status: 'RUNNING' });
      await Repository.addAutomationBatchItems([
        {
          id: 'abi_unconf_1',
          batch_id: batch.batch_id,
          position: 1,
          original_url: 'https://www.instagram.com/reel/Unconf001/',
          shortcode: 'Unconf001',
          rights_confirmed: false,
          rights_status: 'RIGHTS_REJECTED',
        },
      ]);
      const tick = await SequentialSchedulerService.processBatchTick(batch.batch_id, { mock: true });
      check(
        Boolean(tick.error?.includes('RIGHTS') || tick.item?.status === 'FAILED' || !tick.success),
        'SequentialSchedulerService blocks RIGHTS_REJECTED / unconfirmed batch item'
      );

      // Unified ingestion view reports eligibility blockers honestly
      const overview = await UnifiedIngestionService.getOverview();
      const jobEntry = overview.jobs.find((j) => j.id === unconfirmedJob.id);
      check(
        jobEntry?.publishingEligible === false &&
          jobEntry?.rightsStatus === 'RIGHTS_REJECTED' &&
          (jobEntry?.publishingBlockers?.length || 0) > 0,
        'UnifiedIngestionService exposes publishingEligible=false and explicit rights blocker'
      );

      void apifyAcc;
      setD1Database(null);
      rawDb.close();
    }

    // -------------------------------------------------------------------------
    // 3. ApifyMediaStreamingService.recoverFreshCdnUrl() Budget & Idempotency
    // -------------------------------------------------------------------------
    console.log('\n[Section 3] ApifyMediaStreamingService.recoverFreshCdnUrl atomic budget & idempotency...');
    {
      const { rawDb, d1 } = makeFreshSqliteD1();
      setD1Database(d1);
      Repository.resetDemo();

      const account = {
        id: 'apify_acc_budget_1',
        account_name: 'Budget Test Apify',
        user_id: 'usr_bdgt_1',
        username: 'autoshorts_bdgt',
        encrypted_api_token: encryptToken('apify_api_budget_secret_123456'),
        plan_type: 'FREE' as const,
        monthly_budget_usd: 0.05, // tight $0.05 budget for deterministic testing (capped <= $5)
        current_month_usage_usd: 0,
        is_active: true,
        is_default: true,
        connection_status: 'CONNECTED' as const,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await Repository.addApifyAccount(account);

      const source = {
        id: 'src_budget_1',
        profile_url: 'https://www.instagram.com/zackdfilms/',
        username: 'zackdfilms',
        display_name: '@zackdfilms',
        assigned_apify_account_id: account.id,
        scraper_actor_id: 'apify/instagram-scraper',
        is_monitoring_enabled: false,
        is_backfill_enabled: false,
        monitoring_frequency_hours: 12,
        max_batch_size: 20,
        total_reels_discovered: 1,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await Repository.addInstagramSource(source);

      // Seed master_reel as RIGHTS_REJECTED -> recoverFreshCdnUrl MUST preserve existing rights state!
      await Repository.addMasterReel({
        id: 'mr_rec_1',
        source_id: source.id,
        source_username: 'zackdfilms',
        shortcode: 'RecovPreserve1',
        canonical_url: 'https://www.instagram.com/reel/RecovPreserve1/',
        discovery_workflow: 'NEW_REEL_MONITOR',
        acquisition_status: 'URL_EXPIRED',
        publishing_status: 'PENDING',
        retry_count: 0,
        max_retries: 3,
        rights_confirmed: false,
        rights_status: 'RIGHTS_REJECTED',
        rights_evidence: 'Do not publish',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });

      let actorStartCalls = 0;
      const successFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.includes('/runs?')) {
          actorStartCalls++;
          return new Response(
            JSON.stringify({
              data: { id: `run_rec_${actorStartCalls}`, defaultDatasetId: `ds_${actorStartCalls}`, status: 'RUNNING' },
            }),
            { status: 201 }
          );
        }
        if (u.includes('/actor-runs/')) {
          return new Response(
            JSON.stringify({
              data: {
                id: `run_rec_${actorStartCalls}`,
                status: 'SUCCEEDED',
                defaultDatasetId: `ds_${actorStartCalls}`,
                usageTotalUsd: 0.025,
                stats: { runTimeSecs: 4 },
              },
            }),
            { status: 200 }
          );
        }
        if (u.includes('/datasets/')) {
          return new Response(
            JSON.stringify([
              {
                shortCode: 'RecovPreserve1',
                videoUrl: 'https://scontent.cdn.fbcdn.net/v/fresh_rec.mp4?oe=6B100000',
              },
            ]),
            { status: 200 }
          );
        }
        return new Response('Not found', { status: 404 });
      };

      const rec1 = await ApifyMediaStreamingService.recoverFreshCdnUrl(
        'RecovPreserve1',
        source,
        account,
        successFetch,
        { idempotencyKey: 'idem_rec_1', estimatedChargeUsd: 0.025, pollIntervalMs: 0, maxPollAttempts: 1 }
      );
      check(rec1.success === true && Boolean(rec1.freshUrl), 'recoverFreshCdnUrl succeeds within budget');
      check(actorStartCalls === 1, 'Exactly 1 Apify actor start executed on success');

      // Rights preserved after CDN recovery
      const masterAfter = await Repository.getMasterReelByShortcode('RecovPreserve1');
      check(
        masterAfter?.rights_confirmed === false && masterAfter?.rights_status === 'RIGHTS_REJECTED',
        'recoverFreshCdnUrl preserves existing master_reels rights_confirmed=false & RIGHTS_REJECTED'
      );

      // Duplicate idempotencyKey is blocked without calling Apify again
      const recDup = await ApifyMediaStreamingService.recoverFreshCdnUrl(
        'RecovPreserve1',
        source,
        account,
        successFetch,
        { idempotencyKey: 'idem_rec_1', estimatedChargeUsd: 0.025, pollIntervalMs: 0, maxPollAttempts: 1 }
      );
      check(
        recDup.success === false && recDup.code === 'DUPLICATE_RECOVERY_REQUEST' && actorStartCalls === 1,
        'Duplicate idempotencyKey blocks second Apify charge and skips actor start'
      );

      // Pre-start exception / actor failure releases reservation cleanly (usage stays 0.025)
      const failStartFetch: typeof fetch = async () => new Response('Apify error', { status: 500 });
      const recFail = await ApifyMediaStreamingService.recoverFreshCdnUrl(
        'RecovPreserve1',
        source,
        account,
        failStartFetch,
        { idempotencyKey: 'idem_rec_fail', estimatedChargeUsd: 0.02, pollIntervalMs: 0, maxPollAttempts: 1 }
      );
      check(recFail.success === false, 'Failed Apify start returns failure cleanly');
      const summaryAfterFail = await Repository.getApifyMonthlyBudgetSummary(account.id);
      check(
        Math.abs(summaryAfterFail.monthlySpentUsd - 0.025) < 0.0001,
        'Failed actor start settles $0 usage cleanly'
      );

      // Timeout polls settle safely as TIMED_OUT with reserved cost accounted
      const timeoutFetch: typeof fetch = async (url) => {
        const u = String(url);
        if (u.includes('/runs?')) {
          return new Response(JSON.stringify({ data: { id: 'run_to_1', defaultDatasetId: 'ds_to', status: 'RUNNING' } }), {
            status: 201,
          });
        }
        return new Response(JSON.stringify({ data: { id: 'run_to_1', status: 'RUNNING', defaultDatasetId: 'ds_to' } }), {
          status: 200,
        });
      };
      const recTo = await ApifyMediaStreamingService.recoverFreshCdnUrl(
        'RecovPreserve1',
        source,
        account,
        timeoutFetch,
        { idempotencyKey: 'idem_rec_to', estimatedChargeUsd: 0.02, pollIntervalMs: 0, maxPollAttempts: 1 }
      );
      check(recTo.success === false && recTo.timedOut === true, 'Timeout polling marks timedOut=true');

      // Budget now ~$0.045 / $0.05 -> 2 concurrent recoveries requesting $0.02 cannot both exceed ceiling
      const concCallsBefore = actorStartCalls;
      const [c1, c2] = await Promise.all([
        ApifyMediaStreamingService.recoverFreshCdnUrl('RecovPreserve1', source, account, successFetch, {
          idempotencyKey: 'idem_conc_1',
          estimatedChargeUsd: 0.02,
          pollIntervalMs: 0,
          maxPollAttempts: 1,
        }),
        ApifyMediaStreamingService.recoverFreshCdnUrl('RecovPreserve1', source, account, successFetch, {
          idempotencyKey: 'idem_conc_2',
          estimatedChargeUsd: 0.02,
          pollIntervalMs: 0,
          maxPollAttempts: 1,
        }),
      ]);
      check(!c1.success && !c2.success, 'Concurrent requests cannot exceed tight Apify monthly budget');
      check(actorStartCalls === concCallsBefore, 'Zero Apify actor calls invoked when budget exhausted');

      setD1Database(null);
      rawDb.close();
    }

    // -------------------------------------------------------------------------
    // 4. Privacy vs Provider Access, Cross-Isolate D1 Circuit Breaker & Profile->Apify Unification
    // -------------------------------------------------------------------------
    console.log('\n[Section 4] Privacy vs Provider Access, D1 circuit breaker & profile->Apify unification...');
    {
      const { rawDb, d1 } = makeFreshSqliteD1();
      setD1Database(d1);
      Repository.resetDemo();

      const adapter = new StandardPublicWebAdapter();

      // Login wall redirect on direct HTTP -> provider_access_status='LOGIN_GATED', account_privacy='UNKNOWN' (never PRIVATE)
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (async () =>
        new Response('', { status: 302, headers: { Location: 'https://www.instagram.com/accounts/login/' } })) as any;

      try {
        const probeLogin = await adapter.checkProfile('https://www.instagram.com/zackdfilms/');
        check(
          probeLogin.provider_access_status === 'LOGIN_GATED' &&
            probeLogin.account_privacy !== 'PRIVATE',
          'Login wall redirect classified as LOGIN_GATED without misclassifying profile as PRIVATE'
        );

        // Save profile confirmed PUBLIC by operator -> later LOGIN_GATED probe must preserve PUBLIC privacy!
        const createdProf = await Repository.addMonitoredProfile(
          'https://www.instagram.com/zackdfilms/',
          '@zackdfilms'
        );
        await Repository.updateMonitoredProfile(createdProf.id, {
          account_privacy: 'PUBLIC',
          privacy_source: 'OPERATOR_CONFIRMED',
          provider_access_status: 'LOGIN_GATED',
        });

        await Repository.updateMonitoredProfile(createdProf.id, {
          account_privacy: 'UNKNOWN',
          provider_access_status: 'LOGIN_GATED',
        });
        const reloadedProf = await Repository.getMonitoredProfileById(createdProf.id);
        check(
          reloadedProf?.account_privacy === 'PUBLIC' && reloadedProf?.privacy_source === 'OPERATOR_CONFIRMED',
          'Operator-confirmed PUBLIC account_privacy cannot be downgraded by failed/login-gated probes'
        );

        // HTTP 429 -> RATE_LIMITED
        globalThis.fetch = (async () =>
          new Response('Too many requests', { status: 429, headers: { 'Retry-After': '900' } })) as any;
        const probe429 = await adapter.checkProfile('https://www.instagram.com/zackdfilms/');
        check(probe429.provider_access_status === 'RATE_LIMITED', 'HTTP 429 classified as RATE_LIMITED');

        // HTTP 503 -> TRANSIENT_ERROR
        globalThis.fetch = (async () => new Response('Upstream error', { status: 503 })) as any;
        const probe503 = await adapter.checkProfile('https://www.instagram.com/zackdfilms/');
        check(probe503.provider_access_status === 'TRANSIENT_ERROR', 'HTTP 503 classified as TRANSIENT_ERROR');

        // Link @zackdfilms profile -> Apify-backed instagram_source via recover API (no auto-scrape!)
        const recReq = makeAdminRequest(`http://localhost:3000/api/profiles/${createdProf.id}/recover`, {
          action: 'LINK_APIFY_SOURCE',
          confirmedPublicPrivacy: true,
        });
        const recRes = await recoverProfilePost(recReq, {
          params: Promise.resolve({ id: createdProf.id }),
        });
        const recJson = (await recRes.json()) as any;
        check(
          recRes.status === 200 &&
            recJson.source?.is_monitoring_enabled === false &&
            Boolean(recJson.profile?.linked_instagram_source_id),
          'POST /api/profiles/[id]/recover links profile to Apify source with monitoring paused (no auto-scrape)'
        );
      } finally {
        globalThis.fetch = originalFetch;
      }

      // Bounded exponential backoff schedule: 15m -> 1h -> 6h -> 24h (+/-15% jitter)
      const b1 = computeBoundedRetryBackoffMs(1, undefined, 0.5); // 15m
      const b2 = computeBoundedRetryBackoffMs(2, undefined, 0.5); // 1h
      const b3 = computeBoundedRetryBackoffMs(3, undefined, 0.5); // 6h
      const b4 = computeBoundedRetryBackoffMs(4, undefined, 0.5); // 24h
      const b5 = computeBoundedRetryBackoffMs(8, undefined, 0.5); // capped 24h
      check(b1 === 15 * 60 * 1000, 'Backoff step 1 is 15m');
      check(b2 === 60 * 60 * 1000, 'Backoff step 2 is 1h');
      check(b3 === 360 * 60 * 1000, 'Backoff step 3 is 6h');
      check(b4 === 1440 * 60 * 1000 && b5 === 1440 * 60 * 1000, 'Backoff step 4+ caps at 24h');

      // Cross-isolate durable D1 circuit breaker test
      await recordPublicCircuitSuccessD1(1000);
      await recordPublicCircuitFailureD1('LOGIN_GATED', 120, 'login wall 1', 2000);
      await recordPublicCircuitFailureD1('LOGIN_GATED', 120, 'login wall 2', 3000);
      await recordPublicCircuitFailureD1('LOGIN_GATED', 120, 'login wall 3', 4000);
      // Simulate fresh Worker isolate: reset ONLY in-memory circuit breaker
      publicResolverCircuitBreaker.reset();
      const d1BlockedCheck = await canExecutePublicCircuitD1(5000);
      check(
        d1BlockedCheck.allowed === false,
        'D1 provider_circuit_breakers persists OPEN circuit state across fresh Worker isolates'
      );

      setD1Database(null);
      rawDb.close();
    }

    // -------------------------------------------------------------------------
    // 5. Memory & Streaming Safety + Zero Local SSD Checks
    // -------------------------------------------------------------------------
    console.log('\n[Section 5] Memory & streaming safety...');
    {
      check(MAX_PERMITTED_HTML_BYTES === 2 * 1024 * 1024, 'HTML cap is strictly 2 MiB');
      check(MAX_RAM_MUX_BYTES <= 20 * 1024 * 1024, 'In-RAM DASH mux cap is <= 20 MiB');

      let canceled = false;
      let chunksEmitted = 0;
      const hugeStream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksEmitted++;
          if (chunksEmitted > 10) {
            controller.close();
            return;
          }
          controller.enqueue(new Uint8Array(512 * 1024)); // 512 KiB chunks -> > 2 MiB on chunk 5
        },
        cancel() {
          canceled = true;
        },
      });
      const hugeResponse = new Response(hugeStream, { status: 200 });
      const bounded = await readBoundedText(hugeResponse, 2 * 1024 * 1024);
      check(
        bounded.truncated === true && bounded.bytesRead === 2 * 1024 * 1024 && canceled === true,
        'readBoundedText stops at 2 MiB, sets truncated=true, and cancels oversized upstream stream'
      );
    }

    // -------------------------------------------------------------------------
    // 6. Phase 11F UX, MediaResolver Honesty & Manual-First Preparation Flow
    // -------------------------------------------------------------------------
    console.log('\n[Section 6] Phase 11F UX, human-readable errors & manual-first preparation...');
    {
      const loginMsg = formatHumanReadableJobError('[LOGIN_GATED] Instagram redirected to login wall');
      check(
        loginMsg.summary.includes('not account privacy') && Boolean(loginMsg.recoveryAction),
        'formatHumanReadableJobError translates LOGIN_GATED honestly without claiming private account'
      );
      const budgetMsg = formatHumanReadableJobError('APIFY_BUDGET_EXHAUSTED: Monthly limit reached');
      check(
        budgetMsg.summary.includes('$5.00') && Boolean(budgetMsg.recoveryAction),
        'formatHumanReadableJobError translates APIFY_BUDGET_EXHAUSTED clearly'
      );

      // StandardPublicProbeProvider never reports success: true without mediaUrl
      const origProbeFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response('', { status: 200 })) as any;
      try {
        const probeRes = await new StandardPublicProbeProvider().resolve(
          'https://www.instagram.com/reel/ProbeTest01/',
          'ProbeTest01'
        );
        check(
          probeRes.success === false && !probeRes.mediaUrl,
          'StandardPublicProbeProvider never falsely reports success without obtaining a mediaUrl'
        );
      } finally {
        globalThis.fetch = origProbeFetch;
      }

      // Manual-first prepareForManualPublish archives to Drive + generates Gemini metadata while schedule paused (0 YT uploads)
      const { rawDb, d1 } = makeFreshSqliteD1();
      setD1Database(d1);
      Repository.resetDemo();
      await Repository.updatePublishingScheduleSettings({ is_enabled: false });
      const encTok = encryptToken('mock_google_tok_11f');
      await Repository.saveGoogleServiceCredentials({
        service: 'drive',
        encryptedAccessToken: encTok,
        encryptedRefreshToken: encTok,
        expiresAt: Date.now() + 3600000,
        email: 'drive-test@example.com',
        scope: 'https://www.googleapis.com/auth/drive.file',
      });
      await Repository.saveGoogleServiceCredentials({
        service: 'youtube',
        encryptedAccessToken: encTok,
        encryptedRefreshToken: encTok,
        expiresAt: Date.now() + 3600000,
        email: 'yt-test@example.com',
        channelId: 'UCtest11F',
        channelTitle: 'Test Channel 11F',
        scope: 'https://www.googleapis.com/auth/youtube.upload',
      });

      const validStub = Buffer.alloc(128);
      validStub.writeUInt32BE(32, 0);
      validStub.write('ftyp', 4);
      validStub.write('mp42', 8);
      let ytUploadCalled = 0;
      const origPrepFetch = globalThis.fetch;
      globalThis.fetch = (async (url: any, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('upload/youtube')) {
          ytUploadCalled++;
          return new Response('{}', { status: 500 });
        }
        if (u.includes('oauth2.googleapis.com/token')) {
          return new Response(JSON.stringify({ access_token: 'mock_access', expires_in: 3600 }), { status: 200 });
        }
        if (u.includes('cdn.example.com/prep_reel.mp4')) {
          return new Response(init?.method === 'HEAD' ? null : validStub, {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validStub.byteLength) },
          });
        }
        if (u.includes('drive/v3/files?q=')) {
          if (u.includes('vnd.google-apps.folder')) {
            return new Response(JSON.stringify({ files: [{ id: 'fld_11f', name: 'Instagram Reels Backup Staging' }] }), {
              status: 200,
            });
          }
          return new Response(JSON.stringify({ files: [] }), { status: 200 });
        }
        if (u.includes('upload/drive/v3/files?uploadType=resumable')) {
          return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/p11f' } });
        }
        if (u === 'https://upload.drive.test/p11f') {
          return new Response(
            JSON.stringify({ id: 'drv_11f_prep', name: 'reel_Prep11F001_creator.mp4', webViewLink: 'https://drive.google.com/file/d/drv_11f_prep/view' }),
            { status: 200 }
          );
        }
        if (u.includes('drive/v3/files/drv_11f_prep?alt=media')) {
          return new Response(init?.method === 'HEAD' ? null : validStub, {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validStub.byteLength) },
          });
        }
        if (u.includes('drive/v3/files/drv_11f_prep')) {
          return new Response(
            JSON.stringify({ id: 'drv_11f_prep', size: String(validStub.byteLength), trashed: false, mimeType: 'video/mp4', webViewLink: 'https://drive.google.com/file/d/drv_11f_prep/view' }),
            { status: 200 }
          );
        }
        if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
          return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://gemini.upload.mock/11f' } });
        }
        if (u === 'https://gemini.upload.mock/11f') {
          return new Response(
            JSON.stringify({ file: { name: 'files/gem_11f', uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_11f', state: 'ACTIVE' } }),
            { status: 200 }
          );
        }
        if (u.includes('generativelanguage.googleapis.com/v1beta/files/') && init?.method === 'DELETE') {
          return new Response(null, { status: 204 });
        }
        if (u.includes(':generateContent')) {
          return new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          title: 'Studio Experiment Demonstrating Clean Liquid Refraction Patterns',
                          caption: 'Close-up glass cylinder bending directional light beams across dark studio backdrop.',
                          description: 'Visual optics clip exploring refractive rings and layered studio reflections.\n\n#Shorts #Optics #Physics #LightStudy',
                          hashtags: ['#Shorts', '#Optics', '#Physics', '#LightStudy'],
                          keywords: ['liquid refraction', 'optics demo', 'light beams', 'studio science'],
                          category: 'Science & Technology',
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response('Not found', { status: 404 });
      }) as typeof fetch;

      try {
        const prepared = await PipelineService.processSubmission(
          {
            reelUrl: 'https://www.instagram.com/reel/Prep11F001/',
            directVideoUrl: 'https://cdn.example.com/prep_reel.mp4',
            confirmedRights: true,
            rightsEvidence: 'Operator Phase 11F test attestation',
            prepareForManualPublish: true,
          },
          { geminiApiKey: 'mock_gem_key_11f' }
        );
        const stageSummary = buildSubmissionStageSummary(prepared);
        check(
          prepared.status === 'STORED_IN_DRIVE' &&
            prepared.drive_file_id === 'drv_11f_prep' &&
            !prepared.youtube_video_id &&
            ytUploadCalled === 0,
          'prepareForManualPublish archives to Drive and holds with 0 YouTube uploads while schedule paused'
        );
        check(
          prepared.ai_generation_status === 'COMPLETED' &&
            prepared.ai_originality_status === 'PASSED' &&
            Boolean(prepared.ai_youtube_title),
          'prepareForManualPublish generates and validates original Gemini AI metadata in D1'
        );
        check(
          stageSummary.urlAccepted &&
            stageSummary.rightsVerified &&
            stageSummary.mediaRetrieved &&
            stageSummary.videoArchived &&
            stageSummary.metadataValidated &&
            !stageSummary.published,
          'buildSubmissionStageSummary accurately reflects all 6 pipeline stages'
        );
      } finally {
        globalThis.fetch = origPrepFetch;
        setD1Database(null);
        rawDb.close();
      }
    }

    // -----------------------------------------------------------------------
    // 7. Phase 11F.1 — Post-Upload Drive MP4 & YouTube Transcoding Verification
    // -----------------------------------------------------------------------
    console.log('\n[Section 7] Phase 11F.1 post-upload Drive MP4 & YouTube verification...');
    {
      const buildBox = (type: string, payload: Uint8Array): Uint8Array => {
        const out = new Uint8Array(8 + payload.byteLength);
        const dv = new DataView(out.buffer);
        dv.setUint32(0, out.byteLength, false);
        for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
        out.set(payload, 8);
        return out;
      };
      const concat = (...parts: Uint8Array[]): Uint8Array => {
        const total = parts.reduce((s, p) => s + p.byteLength, 0);
        const out = new Uint8Array(total);
        let pos = 0;
        for (const p of parts) {
          out.set(p, pos);
          pos += p.byteLength;
        }
        return out;
      };
      const mkHandler = (h: string) => {
        const p = new Uint8Array(12);
        for (let i = 0; i < 4; i++) p[8 + i] = h.charCodeAt(i);
        return buildBox('hdlr', p);
      };
      const mkTkhd = (id: number, w: number, h: number) => {
        const p = new Uint8Array(84);
        const dv = new DataView(p.buffer);
        dv.setUint32(12, id, false);
        dv.setUint32(76, w << 16, false);
        dv.setUint32(80, h << 16, false);
        return buildBox('tkhd', p);
      };
      const mkStsdVideo = () => {
        const entry = buildBox('avc1', new Uint8Array(16));
        const stsdPayload = concat(new Uint8Array(8), entry);
        return buildBox('stbl', buildBox('stsd', stsdPayload));
      };
      const mkStsdAudio = () => {
        const aPayload = new Uint8Array(28);
        const dv = new DataView(aPayload.buffer);
        dv.setUint16(16, 2, false);
        dv.setUint32(24, 48000 << 16, false);
        const entry = buildBox('mp4a', aPayload);
        const stsdPayload = concat(new Uint8Array(8), entry);
        return buildBox('stbl', buildBox('stsd', stsdPayload));
      };
      const mvhdP = new Uint8Array(20);
      new DataView(mvhdP.buffer).setUint32(12, 1000, false);
      new DataView(mvhdP.buffer).setUint32(16, 32000, false);
      const mdhdP = new Uint8Array(20);
      new DataView(mdhdP.buffer).setUint32(12, 1000, false);
      new DataView(mdhdP.buffer).setUint32(16, 32000, false);

      const moov = buildBox(
        'moov',
        concat(
          buildBox('mvhd', mvhdP),
          buildBox('trak', concat(mkTkhd(1, 1080, 1920), buildBox('mdia', concat(buildBox('mdhd', mdhdP), mkHandler('vide'), buildBox('minf', mkStsdVideo()))))),
          buildBox('trak', concat(mkTkhd(2, 0, 0), buildBox('mdia', concat(buildBox('mdhd', mdhdP), mkHandler('soun'), buildBox('minf', mkStsdAudio())))))
        )
      );
      const ftyp = buildBox('ftyp', new Uint8Array([0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]));
      const syntheticMp4 = concat(ftyp, moov);

      const inspected = inspectMp4TracksFromBytes(syntheticMp4, { totalBytes: syntheticMp4.byteLength, contentType: 'video/mp4' });
      check(
        inspected.valid &&
          inspected.hasVideoTrack &&
          inspected.hasAudioTrack &&
          inspected.videoCodecs.includes('avc1') &&
          inspected.audioCodecs.includes('mp4a') &&
          inspected.width === 1080 &&
          inspected.height === 1920 &&
          inspected.isVertical === true &&
          inspected.channelCount === 2 &&
          inspected.sampleRate === 48000 &&
          inspected.durationSeconds === 32,
        'inspectMp4TracksFromBytes extracts vertical dimensions, video/audio codecs, stereo channels, and sample rate'
      );

      const { rawDb, d1 } = makeFreshSqliteD1();
      setD1Database(d1);
      Repository.resetDemo();
      const origVerifyFetch = globalThis.fetch;
      let pollCount = 0;
      let insertCalls = 0;
      try {
        const job = await Repository.addUploadJob({
          id: 'job_verify_11f1',
          reel_id: 'reel_Verify11F1',
          shortcode: 'Verify11F1',
          account_username: 'zackdfilms',
          caption: 'Original Instagram Caption #11F1',
          original_caption: 'Original Instagram Caption #11F1',
          original_reel_url: 'https://www.instagram.com/reel/Verify11F1/',
          drive_file_id: 'drv_verify_11f1',
          drive_file_url: 'https://drive.google.com/file/d/drv_verify_11f1/view',
          youtube_video_id: 'yt_11f1_ok',
          youtube_video_url: 'https://youtube.com/shorts/yt_11f1_ok',
          youtube_privacy_status: 'private',
          status: 'COMPLETED',
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
          rights_evidence: 'Operator verified',
          ai_youtube_title: 'Studio Experiment Demonstrating Light Refraction',
          ai_youtube_description: 'Independent explanation of curved beam optics across a clear vessel. #Shorts #Optics #Physics',
          ai_hashtags_json: JSON.stringify(['#Shorts', '#Optics', '#Physics']),
          ai_keywords_json: JSON.stringify(['light refraction', 'optics demo', 'studio physics']),
          ai_youtube_category: 'Science & Technology',
          ai_youtube_category_id: '28',
          ai_model: 'gemini-3.5-flash-lite',
          ai_generation_status: 'COMPLETED',
          ai_originality_status: 'PASSED',
          ai_similarity_score: 0,
        });

        globalThis.fetch = (async (url: any) => {
          const u = String(url);
          if (u.includes('upload/youtube')) {
            insertCalls++;
            return new Response('{}', { status: 500 });
          }
          if (u.includes('drive/v3/files/drv_verify_11f1?alt=media')) {
            return new Response(Buffer.from(syntheticMp4), {
              status: 206,
              headers: {
                'Content-Type': 'video/mp4',
                'Content-Range': `bytes 0-${syntheticMp4.byteLength - 1}/${syntheticMp4.byteLength}`,
              },
            });
          }
          if (u.includes('youtube/v3/videos')) {
            pollCount++;
            if (pollCount === 1) {
              return new Response(
                JSON.stringify({
                  items: [{
                    id: 'yt_11f1_ok',
                    snippet: {
                      title: 'Studio Experiment Demonstrating Light Refraction',
                      description: 'Independent explanation of curved beam optics across a clear vessel. #Shorts #Optics #Physics',
                      categoryId: '28',
                      tags: ['light refraction', 'optics demo', 'studio physics'],
                    },
                    status: { privacyStatus: 'private', uploadStatus: 'uploaded' },
                    processingDetails: { processingStatus: 'processing' },
                    contentDetails: {},
                  }],
                }),
                { status: 200 }
              );
            }
            return new Response(
              JSON.stringify({
                items: [{
                  id: 'yt_11f1_ok',
                  snippet: {
                    title: 'Studio Experiment Demonstrating Light Refraction',
                    description: 'Independent explanation of curved beam optics across a clear vessel. #Shorts #Optics #Physics',
                    categoryId: '28',
                    tags: ['light refraction', 'optics demo', 'studio physics'],
                  },
                  status: { privacyStatus: 'private', uploadStatus: 'processed' },
                  processingDetails: { processingStatus: 'succeeded' },
                  contentDetails: { duration: 'PT32S' },
                  fileDetails: {
                    videoStreams: [{ codec: 'h264', widthPixels: 1080, heightPixels: 1920, frameRateFps: 30 }],
                    audioStreams: [{ codec: 'aac', channelCount: 2 }],
                  },
                  player: { embedHtml: '<iframe width="1080" height="1920" src="https://www.youtube.com/embed/yt_11f1_ok"></iframe>' },
                }],
              }),
              { status: 200 }
            );
          }
          throw new Error(`Unexpected verify fetch URL: ${u}`);
        }) as any;

        const verifyRes = await PipelineService.verifyPublishedUpload(job.id, {
          maxPollAttempts: 3,
          skipDelay: true,
          driveToken: 'drv_tok',
          youtubeToken: 'yt_tok',
        });

        check(
          pollCount === 2 && insertCalls === 0,
          'verifyPublishedUpload retries read-only videos.list during processing and never calls videos.insert'
        );
        check(
          verifyRes.driveInspection.hasAudioTrack &&
            verifyRes.driveInspection.audioCodecs.includes('mp4a') &&
            verifyRes.youtubeInspection.processingStatus === 'succeeded' &&
            verifyRes.youtubeInspection.durationSeconds === 32 &&
            verifyRes.youtubeInspection.isVertical === true &&
            verifyRes.youtubeInspection.shortsEligible === true &&
            verifyRes.youtubeInspection.fileAudioStreams[0]?.codec === 'aac',
          'verifyPublishedUpload verifies Drive audio+video tracks and YouTube post-transcoding Shorts eligibility'
        );
        check(
          verifyRes.metadataComparison.titleMatches === true &&
            verifyRes.metadataComparison.descriptionMatches === true &&
            verifyRes.metadataComparison.categoryMatches === true &&
            verifyRes.metadataComparison.visibilityIsPrivate === true &&
            verifyRes.metadataComparison.originalCaptionReused === false,
          'verifyPublishedUpload confirms saved metadata matches YouTube upload with private visibility and 0 caption reuse'
        );

        // Verify fallback when YouTube rejects fileDetails/processingDetails (403)
        let fbCalls = 0;
        globalThis.fetch = (async (url: any) => {
          fbCalls++;
          const u = String(url);
          if (u.includes('processingDetails')) {
            return new Response('Forbidden', { status: 403 });
          }
          return new Response(
            JSON.stringify({
              items: [{
                id: 'yt_11f1_ok',
                snippet: { title: 'Test', description: 'Desc', categoryId: '28' },
                status: { privacyStatus: 'private', uploadStatus: 'processed' },
                contentDetails: { duration: 'PT19S' },
                player: { embedHtml: '<iframe width="405" height="720"></iframe>' },
              }],
            }),
            { status: 200 }
          );
        }) as any;
        const fbDetails = await YouTubeService.getVideoDetails('yt_11f1_ok', 'yt_tok');
        check(
          fbCalls === 2 && fbDetails.durationSeconds === 19 && fbDetails.isVertical === true && fbDetails.shortsEligible === true,
          'YouTubeService.getVideoDetails gracefully falls back to core parts if fileDetails returns 403'
        );
      } finally {
        globalThis.fetch = origVerifyFetch;
        setD1Database(null);
        rawDb.close();
      }
    }

    console.log('\n================================================================');
    console.log(`ALL PHASE 11E/11F OFFLINE TESTS PASSED (${passed} assertions OK)`);
    console.log('================================================================');
  } finally {
    if (prevEnv !== undefined) process.env.ENVIRONMENT = prevEnv;
    else delete process.env.ENVIRONMENT;
    if (prevPassive !== undefined) process.env.PASSIVE_STAGING_MODE = prevPassive;
    else delete process.env.PASSIVE_STAGING_MODE;
    if (prevAdminSecret !== undefined) process.env.ADMIN_SESSION_SECRET = prevAdminSecret;
    else delete process.env.ADMIN_SESSION_SECRET;
    if (prevAdminKey !== undefined) process.env.ADMIN_ACCESS_KEY = prevAdminKey;
    else delete process.env.ADMIN_ACCESS_KEY;
  }
}

runPhase11ETests().catch((err) => {
  console.error('\n❌ Phase 11E test suite failed:', err);
  process.exit(1);
});
