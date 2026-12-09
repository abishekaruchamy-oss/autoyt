/**
 * tests/phase11l1-engine-wiring.test.ts
 *
 * Offline verification suite for AutoShorts Phase 11L.1A:
 * Verifies due-poll frequency/backoff enforcement, atomic Apify $5 budget & circuit breaker,
 * idempotent master_reels -> upload_jobs bridging with fail-closed source_authorizations,
 * duplicate/terminal job protection, first-run flood caps, PipelineService.runSync skip for
 * APIFY_MONITOR profiles, passive staging / 0-0-0 gates, webhook security, and wrangler.jsonc config.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { AutomaticPipelineService } from '../src/server/services/automaticPipelineService';
import { NewReelMonitorService } from '../src/server/services/newReelMonitorService';
import { PipelineService } from '../src/server/services/pipelineService';
import { ScheduledCronService } from '../src/server/services/scheduledCronService';
import { GeminiVideoAiService } from '../src/server/services/geminiVideoAiService';
import * as apifyWebhookRoute from '../src/app/api/webhooks/apify/route';
import { encryptToken } from '../src/lib/crypto';
import { signApifyWebhookToken } from '../src/lib/auth';
import { ApifyAccount, InstagramSource } from '../src/types';

function buildValidMp4Bytes(): Uint8Array {
  const mkBox = (type: string, payload: Uint8Array) => {
    const out = new Uint8Array(8 + payload.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, out.length, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const concat = (...parts: Uint8Array[]) => {
    const total = parts.reduce((s, p) => s + p.length, 0);
    const out = new Uint8Array(total);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.length;
    }
    return out;
  };

  const ftyp = mkBox(
    'ftyp',
    new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d])
  );
  const mvhdPayload = new Uint8Array(100);
  const mvhdDv = new DataView(mvhdPayload.buffer);
  mvhdDv.setUint32(12, 1000, false);
  mvhdDv.setUint32(16, 15000, false);
  const mvhd = mkBox('mvhd', mvhdPayload);

  const mkTrak = (handler: 'vide' | 'soun', codec: string, w = 1080, h = 1920) => {
    const tkhdPayload = new Uint8Array(84);
    const tkhdDv = new DataView(tkhdPayload.buffer);
    tkhdDv.setUint32(76, w << 16, false);
    tkhdDv.setUint32(80, h << 16, false);
    const tkhd = mkBox('tkhd', tkhdPayload);

    const hdlrPayload = new Uint8Array(24);
    for (let i = 0; i < 4; i++) hdlrPayload[8 + i] = handler.charCodeAt(i);
    const hdlr = mkBox('hdlr', hdlrPayload);

    let stsdEntry: Uint8Array;
    if (handler === 'vide') {
      const p = new Uint8Array(78);
      const dv = new DataView(p.buffer);
      dv.setUint16(24, w, false);
      dv.setUint16(26, h, false);
      stsdEntry = mkBox(codec, p);
    } else {
      const p = new Uint8Array(28);
      const dv = new DataView(p.buffer);
      dv.setUint16(16, 2, false);
      dv.setUint32(24, 44100 << 16, false);
      stsdEntry = mkBox(codec, p);
    }
    const stsdHeader = new Uint8Array(8);
    new DataView(stsdHeader.buffer).setUint32(4, 1, false);
    const stsd = mkBox('stsd', concat(stsdHeader, stsdEntry));
    const stbl = mkBox('stbl', stsd);
    const minf = mkBox('minf', stbl);
    const mdia = mkBox('mdia', concat(hdlr, minf));
    return mkBox('trak', concat(tkhd, mdia));
  };

  const moov = mkBox('moov', concat(mvhd, mkTrak('vide', 'avc1', 1080, 1920), mkTrak('soun', 'mp4a')));
  const mdat = mkBox('mdat', new Uint8Array([0x01, 0x02, 0x03, 0x04]));
  return concat(ftyp, moov, mdat);
}

function makeFreshDb() {
  const rawDb = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  rawDb.exec(schema);
  const d1 = createSqliteD1Adapter(rawDb as any);
  Repository.resetDemo();
  setD1Database(d1);
  return { rawDb, d1 };
}

async function seedGoogleCredsAndSettings(options: {
  automationEnabled: boolean;
  scheduleEnabled: boolean;
  dailyTarget?: number;
}) {
  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: encryptToken('mock-drive-token'),
    encryptedRefreshToken: encryptToken('mock-drive-refresh'),
    expiresAt: Date.now() + 3600_000,
    email: 'drive@test.local',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: encryptToken('mock-yt-token'),
    encryptedRefreshToken: encryptToken('mock-yt-refresh'),
    expiresAt: Date.now() + 3600_000,
    email: 'yt@test.local',
    channelId: 'UC_TEST_11L1',
    channelTitle: 'TestChannel11L1',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
  });
  await Repository.updateAutomationSettings({
    is_enabled: options.automationEnabled,
    default_visibility: 'public',
    max_uploads_per_day: options.dailyTarget ?? 2,
    drive_folder_id: 'folder_11l1',
    drive_folder_name: 'Instagram Reels Backup',
  });
  await Repository.updatePublishingScheduleSettings({
    is_enabled: options.scheduleEnabled,
    daily_target: options.dailyTarget ?? 2,
    weekly_target: 14,
    min_interval_hours: 6.0,
    timezone: 'Asia/Kolkata',
    slots: ['12:00', '18:30'],
    apply_to_historical: false,
    apply_to_new: true,
  });
}

async function seedApifyAndSource(options?: {
  monitoringEnabled?: boolean;
  lastMonitoredAt?: string | null;
  nextRetryAt?: string | null;
  maxBatchSize?: number;
  monthlySpentUsd?: number;
}) {
  const nowIso = new Date().toISOString();
  const apifyAccount: ApifyAccount = {
    id: 'apify_11l1',
    account_name: 'tfilm-apify',
    encrypted_api_token: encryptToken('apify_test_token_11l1'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: options?.monthlySpentUsd ?? 0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: nowIso,
    updated_at: nowIso,
  };
  await Repository.addApifyAccount(apifyAccount);
  if ((options?.monthlySpentUsd ?? 0) > 0) {
    await Repository.recordApifyUsage({
      id: 'usage_seed_11l1',
      apify_account_id: apifyAccount.id,
      run_id: 'run_seed_11l1',
      actor_id: 'apify/instagram-scraper',
      workflow_type: 'NEW_REEL_MONITOR',
      charge_usd: options!.monthlySpentUsd!,
      dataset_items_count: 1,
      recorded_at: nowIso,
    });
  }

  const profile = await Repository.addMonitoredProfile('https://www.instagram.com/zackdfilms/', '@zackdfilms');
  const source: InstagramSource = {
    id: 'source_11l1_zack',
    profile_url: 'https://www.instagram.com/zackdfilms/',
    username: 'zackdfilms',
    display_name: '@zackdfilms',
    assigned_apify_account_id: apifyAccount.id,
    scraper_actor_id: 'apify/instagram-scraper',
    scraper_task_id: null,
    monitoring_frequency_hours: 6,
    max_batch_size: options?.maxBatchSize ?? 50,
    is_monitoring_enabled: options?.monitoringEnabled ?? true,
    is_backfill_enabled: false,
    total_reels_discovered: 0,
    last_monitored_at: options?.lastMonitoredAt ?? null,
    next_retry_at: options?.nextRetryAt ?? null,
    monitored_profile_id: profile.id,
    account_privacy: 'PUBLIC',
    provider_access_status: 'APIFY_FALLBACK_ACTIVE',
    privacy_source: 'OPERATOR_CONFIRMED',
    created_at: nowIso,
    updated_at: nowIso,
  };
  await Repository.addInstagramSource(source);
  await Repository.updateMonitoredProfile(profile.id, {
    linked_instagram_source_id: source.id,
    current_provider: 'APIFY_MONITOR',
    provider_access_status: 'APIFY_FALLBACK_ACTIVE',
    account_privacy: 'PUBLIC',
    privacy_source: 'OPERATOR_CONFIRMED',
  });

  return { apifyAccount, source, profile };
}

async function runTests() {
  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.strictEqual(cond, true, `FAILED: ${label}`);
    console.log(`  ✓ PASS: ${label}`);
    passed++;
  };

  process.env.ADMIN_ACCESS_KEY = 'test_admin_key_11l1';
  process.env.ADMIN_SESSION_SECRET = 'test_session_secret_11l1_at_least_32_chars';
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.GEMINI_API_KEY = 'mock_gemini_key_11l1';
  process.env.ENVIRONMENT = 'production';
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_SCHEDULED_POLLING;
  delete process.env.DISABLE_AUTOMATIC_UPLOADS;

  const validMp4 = buildValidMp4Bytes();
  // 2026-12-08 12:05 IST = 06:35 UTC (Slot 1 due!)
  const slot1IstMs = Date.parse('2026-12-08T06:35:00.000Z');

  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11L.1A — ENGINE WIRING REGRESSION SUITE');
  console.log('================================================================');

  // ---------------------------------------------------------------------------
  // TEST 1: scheduled() due-poll frequency, initial-scrape limit, backoff, circuit & single charge
  // ---------------------------------------------------------------------------
  console.log('\n[Test 1] Due-poll frequency, initial-scrape limit, backoff, circuit & budget...');
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true });
    const { source, apifyAccount } = await seedApifyAndSource({ maxBatchSize: 50 });

    const apifyBodies: any[] = [];
    const apifyWebhookUrls: string[] = [];
    let datasetFetchCount = 0;

    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('api.apify.com/v2/acts/') && u.includes('/runs')) {
        const parsed = new URL(u);
        const whParam = parsed.searchParams.get('webhooks');
        if (whParam) {
          const wh = JSON.parse(Buffer.from(whParam, 'base64').toString('utf8'));
          apifyWebhookUrls.push(wh[0]?.requestUrl || '');
        }
        apifyBodies.push(JSON.parse(String(init?.body || '{}')));
        return new Response(
          JSON.stringify({
            data: {
              id: `run_11l1_${apifyBodies.length}`,
              actId: 'apify/instagram-scraper',
              status: 'RUNNING',
              defaultDatasetId: 'ds_11l1_1',
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes('api.apify.com/v2/datasets/ds_11l1_1/items')) {
        datasetFetchCount++;
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (u.includes('oauth2.googleapis.com')) {
        return new Response(JSON.stringify({ access_token: 'mock', expires_in: 3600 }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    try {
      const cronEnv = {
        ENVIRONMENT: 'production',
        ENABLE_APIFY_MONITOR_CRON: 'true',
        NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
      };

      // Tick 1 at 12:05 IST -> due! Should trigger once with initial limit <= 5 and signed webhook
      const tick1 = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs },
        cronEnv
      );
      check(tick1.mode === 'PRODUCTION_ACTIVE', 'Tick 1 ran in PRODUCTION_ACTIVE mode');
      check(tick1.apifyPollSummary?.triggered === 1, 'Tick 1 triggered 1 due Apify monitoring poll');
      check(apifyBodies[0]?.resultsLimit === 5, `Initial scrape resultsLimit capped to 5 (got ${apifyBodies[0]?.resultsLimit})`);
      check(
        Array.isArray(apifyBodies[0]?.directUrls) &&
          apifyBodies[0].directUrls[0] === source.profile_url &&
          apifyBodies[0]?.profiles === undefined &&
          apifyBodies[0]?.resultsType === 'reels',
        'triggerMonitoringRun sends directUrls (not profiles) with resultsType="reels"'
      );
      check(
        apifyWebhookUrls[0]?.startsWith('https://autoshorts.abishekabishek6660.workers.dev/api/webhooks/apify?') &&
          apifyWebhookUrls[0]?.includes('sig='),
        'Webhook URL includes configured app URL and HMAC ?sig='
      );

      // Tick 2 30 min later (12:35 IST) -> 6h window NOT elapsed -> skipped!
      const tick2 = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs + 30 * 60_000 },
        cronEnv
      );
      check(
        tick2.apifyPollSummary?.triggered === 0 && tick2.apifyPollSummary?.skippedPausedOrRecent === 1,
        'Tick 2 (30 min later) skipped polling because 6h frequency had not elapsed'
      );

      // Webhook completion for run_11l1_1 must NOT double-charge $0.025
      const whRes = await NewReelMonitorService.handleWebhookPayload(
        {
          eventType: 'ACTOR.RUN.SUCCEEDED',
          eventData: { actorRunId: 'run_11l1_1', defaultDatasetId: 'ds_11l1_1' },
        },
        { sourceId: source.id, accountId: apifyAccount.id }
      );
      check(whRes.success && datasetFetchCount === 1, 'Webhook processed dataset cleanly');
      const budgetAfter = await Repository.getApifyMonthlyBudgetSummary(apifyAccount.id);
      check(
        Math.abs(budgetAfter.accountSpentUsd - 0.025) < 1e-6,
        `Single run charged once ($0.025, got $${budgetAfter.accountSpentUsd})`
      );

      // Backoff enforcement: 7 hours later, but next_retry_at is 8 hours later -> skipped!
      await Repository.updateInstagramSource(source.id, {
        next_retry_at: new Date(slot1IstMs + 8 * 3600_000).toISOString(),
      });
      const tick3 = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs + 7 * 3600_000 },
        cronEnv
      );
      check(
        tick3.apifyPollSummary?.triggered === 0 && tick3.apifyPollSummary?.skippedPausedOrRecent === 1,
        'Tick 3 skipped polling while source is in next_retry_at backoff'
      );

      // Circuit breaker OPEN blocks triggerMonitoringRun
      await Repository.updateInstagramSource(source.id, { next_retry_at: null });
      await Repository.recordProviderCircuitFailure('APIFY_MONITOR', {
        failureType: 'APIFY_MONITOR_ERROR',
        reason: 'Simulated outage',
        failureThreshold: 1,
        nowMs: slot1IstMs + 9 * 3600_000,
      });
      const tick4 = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs + 9 * 3600_000 + 1000 },
        cronEnv
      );
      check(
        tick4.apifyPollSummary?.triggered === 0 && tick4.apifyPollSummary?.failed === 1,
        'Open APIFY_MONITOR circuit breaker blocked Apify call'
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 2: master_reels -> upload_jobs bridge + source_authorizations (authorized vs unauthorized)
  // ---------------------------------------------------------------------------
  console.log('\n[Test 2] master_reels -> upload_jobs bridge & fail-closed source_authorizations...');
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true, dailyTarget: 2 });
    const { source, apifyAccount } = await seedApifyAndSource();

    // Ingest 1 reel via NewReelMonitorService.processDatasetItems -> must land in master_reels with rights_confirmed=false
    const ingestRes = await NewReelMonitorService.processDatasetItems(
      [
        {
          shortcode: 'BridgeAuth01',
          url: 'https://www.instagram.com/reel/BridgeAuth01/',
          caption: 'Deep sea creature @zackdfilms',
          timestamp: '2026-12-08T05:00:00.000Z',
          duration: 15,
          videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/BridgeAuth01.mp4?oe=6B999999',
        },
      ],
      {
        source,
        apifyAccountId: apifyAccount.id,
        runId: 'run_bridge_1',
        datasetId: 'ds_bridge_1',
        workflow: 'NEW_REEL_MONITOR',
      }
    );
    check(ingestRes.newlyDiscoveredCount === 1, 'Ingested 1 reel into master_reels');
    const masterRow = await Repository.getMasterReelByShortcode('BridgeAuth01');
    check(
      Boolean(masterRow && masterRow.rights_confirmed === false && masterRow.rights_status === 'PENDING_RIGHTS_REVIEW'),
      'NewReelMonitorService stays fail-closed (rights_confirmed=false)'
    );

    // Sub-case A: NO active source_authorizations -> bridge creates job, AutomaticPipelineService holds WAITING_FOR_AUTHORIZATION
    let uploadHits = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      uploadHits++;
      return new Response('{}', { status: 500 });
    }) as typeof fetch;

    try {
      const bridgeRes = await AutomaticPipelineService.bridgeNewMasterReelsToJobs({ nowMs: slot1IstMs });
      check(bridgeRes.bridgedCount === 1, 'Bridged 1 master_reels row into upload_jobs');
      const bridgedJob = await Repository.getUploadJobByShortcode('BridgeAuth01');
      check(
        Boolean(bridgedJob && bridgedJob.status === 'RECEIVED' && bridgedJob.rights_confirmed === false),
        'Bridged upload_job starts in RECEIVED with rights_confirmed=false'
      );

      const tickHold = await AutomaticPipelineService.processScheduledTick({ nowMs: slot1IstMs });
      const heldJob = await Repository.getUploadJobByShortcode('BridgeAuth01');
      check(
        tickHold.heldAuthCount === 1 &&
          heldJob?.status === 'WAITING_FOR_AUTHORIZATION' &&
          uploadHits === 0,
        'Unauthorized bridged job held fail-closed in WAITING_FOR_AUTHORIZATION with 0 external calls'
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    // Sub-case B: Grant ACTIVE source_authorizations for zackdfilms -> reset job or bridge fresh reel -> completes end-to-end!
    await Repository.upsertSourceAuthorization({
      sourceHandleOrUrl: 'zackdfilms',
      authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
      authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
      operatorIdentity: 'operator-admin',
      auditEvidence: 'Operator-confirmed explicit creator authorization for @zackdfilms.',
      expiresAt: '2027-03-08T23:59:59.000Z',
    });

    await NewReelMonitorService.processDatasetItems(
      [
        {
          shortcode: 'BridgeAuth02',
          url: 'https://www.instagram.com/reel/BridgeAuth02/',
          caption: 'Antarctic ice mystery @zackdfilms',
          timestamp: '2026-12-08T06:00:00.000Z',
          duration: 18,
          videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/BridgeAuth02.mp4?oe=6B999999',
        },
      ],
      {
        source,
        apifyAccountId: apifyAccount.id,
        runId: 'run_bridge_2',
        datasetId: 'ds_bridge_2',
        workflow: 'NEW_REEL_MONITOR',
      }
    );

    let driveUploads = 0;
    let ytInserts = 0;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u === 'https://www.instagram.com/' || u === 'https://instagram.com/') {
        return new Response('<html>ok</html>', {
          status: 200,
          headers: { 'Set-Cookie': 'csrftoken=mock_csrf; Path=/; HttpOnly' },
        });
      }
      if (u.includes('instagram.com/reel/') || u.includes('instagram.com/p/')) {
        const payload = {
          require: [
            [
              'RelayPrefetchedStreamCache',
              'next',
              [],
              [
                {
                  __bbox: {
                    result: {
                      data: {
                        xig_polaris_media: {
                          if_not_gated_logged_out: {
                            code: 'BridgeAuth02',
                            caption: { text: 'Antarctic ice mystery @zackdfilms' },
                            user: { username: 'zackdfilms' },
                            video_duration: 18,
                            video_versions: [
                              {
                                url: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/BridgeAuth02.mp4?oe=6B999999',
                                width: 1080,
                                height: 1920,
                                type: 101,
                              },
                            ],
                          },
                        },
                      },
                    },
                  },
                },
              ],
            ],
          ],
        };
        return new Response(`<html><script type="application/json" data-sjs>${JSON.stringify(payload)}</script></html>`, {
          status: 200,
        });
      }
      if (u.includes('fbcdn.net')) {
        if (init?.method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
          });
        }
        const range = (init?.headers as Record<string, string> | undefined)?.Range || '';
        return new Response(validMp4, {
          status: range ? 206 : 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(validMp4.length),
            ...(range ? { 'Content-Range': `bytes 0-${validMp4.length - 1}/${validMp4.length}` } : {}),
          },
        });
      }
      if (u.includes('googleapis.com/drive/v3/files') && (!init?.method || init.method === 'GET' || init.method === 'HEAD')) {
        if (u.includes('alt=media')) {
          if (init?.method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
            });
          }
          return new Response(validMp4, {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
          });
        }
        if (u.includes('vnd.google-apps.folder')) {
          return new Response(JSON.stringify({ files: [{ id: 'folder_11l1', name: 'Instagram Reels Backup' }] }), {
            status: 200,
          });
        }
        return new Response(
          JSON.stringify({ id: 'drv_11l1_1', name: 'reel.mp4', mimeType: 'video/mp4', size: String(validMp4.length), trashed: false }),
          { status: 200 }
        );
      }
      if (u.includes('googleapis.com/upload/drive/v3/files')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/s11l1' } });
      }
      if (u.startsWith('https://upload.drive.test/')) {
        driveUploads++;
        return new Response(
          JSON.stringify({ id: 'drv_11l1_1', webViewLink: 'https://drive.google.com/file/d/drv_11l1_1/view', size: String(validMp4.length) }),
          { status: 200 }
        );
      }
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://upload.gemini.test/f11l1' } });
      }
      if (u.startsWith('https://upload.gemini.test/')) {
        return new Response(
          JSON.stringify({
            file: {
              name: 'files/mock_11l1',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_11l1',
              mimeType: 'video/mp4',
              state: 'ACTIVE',
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes('generativelanguage.googleapis.com/v1beta/files/mock_11l1')) {
        return new Response(
          JSON.stringify({
            name: 'files/mock_11l1',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_11l1',
            mimeType: 'video/mp4',
            state: 'ACTIVE',
          }),
          { status: 200 }
        );
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: 'Why Subglacial Lakes Stay Liquid Under Miles Of Ice #shorts',
                        caption: 'Subglacial lake pressure physics explained',
                        description: 'Exploring geothermal heat and pressure melting beneath thick polar ice sheets in clear visual detail. #shorts #science #antarctica',
                        hashtags: ['#shorts', '#science', '#antarctica'],
                        keywords: ['subglacial lake', 'geothermal', 'polar physics', 'ice sheet', 'science'],
                        category: 'Science & Technology',
                        categoryId: '28',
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
      if (u.includes('googleapis.com/upload/youtube/v3/videos')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/yt11l1' } });
      }
      if (u.startsWith('https://upload.youtube.test/')) {
        ytInserts++;
        return new Response(JSON.stringify({ id: 'yt_11l1_short_1' }), { status: 200 });
      }
      if (u.includes('youtube/v3/videos')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'yt_11l1_short_1',
                status: { privacyStatus: 'public', uploadStatus: 'processed' },
                processingDetails: { processingStatus: 'succeeded' },
                contentDetails: { duration: 'PT18S' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes('googleapis.com/drive/v3/about')) {
        return new Response(JSON.stringify({ storageQuota: { limit: '1000000', usage: '1000' } }), { status: 200 });
      }
      if (u.includes('googleapis.com/youtube/v3/channels')) {
        return new Response(JSON.stringify({ items: [{ id: 'UC_TEST_11L1' }] }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    try {
      const cronRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs },
        { ENVIRONMENT: 'production', ENABLE_APIFY_MONITOR_CRON: 'false' }
      );
      const completedJob = await Repository.getUploadJobByShortcode('BridgeAuth02');
      const syncedMaster = await Repository.getMasterReelByShortcode('BridgeAuth02');
      check(
        cronRes.bridgeSummary?.bridgedCount === 1 &&
          completedJob?.status === 'COMPLETED' &&
          completedJob?.youtube_video_id === 'yt_11l1_short_1' &&
          completedJob?.rights_confirmed === true &&
          driveUploads === 1 &&
          ytInserts === 1 &&
          syncedMaster?.publishing_status === 'PUBLISHED',
        'Authorized bridged Reel completed end-to-end (source_authorizations -> Drive -> Gemini -> YouTube) and synced master_reels'
      );

      // Re-running bridge must be idempotent (0 duplicates)
      const secondBridge = await AutomaticPipelineService.bridgeNewMasterReelsToJobs({ nowMs: slot1IstMs });
      check(secondBridge.bridgedCount === 0, 'Second bridge pass produced 0 duplicate jobs');
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 3 & 4: Duplicate/terminal job protection + per-tick flood bound (<= 2)
  // ---------------------------------------------------------------------------
  console.log('\n[Test 3 & 4] Duplicate/terminal job protection & per-tick flood cap...');
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true, dailyTarget: 2 });
    const { source, apifyAccount } = await seedApifyAndSource();

    // Seed terminal FAILED job and COMPLETED registry entry
    await Repository.addUploadJob({
      reel_id: 'reel_TermFail01',
      shortcode: 'TermFail01',
      original_reel_url: 'https://www.instagram.com/reel/TermFail01/',
      caption: 'Old failed job',
      account_username: 'zackdfilms',
      status: 'FAILED',
      rights_confirmed: false,
      rights_status: 'PENDING_RIGHTS_REVIEW',
    });
    await Repository.upsertUploadRegistry({
      shortcode: 'AlreadyPub01',
      reel_id: 'reel_AlreadyPub01',
      youtube_video_id: 'yt_existing_99',
      publishing_status: 'PUBLISHED',
      acquisition_source: 'MANUAL_SUBMISSION',
    });

    const batchItems = [
      {
        shortcode: 'TermFail01',
        url: 'https://www.instagram.com/reel/TermFail01/',
        timestamp: '2026-12-08T06:30:00.000Z',
        duration: 15,
        videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/TermFail01.mp4',
      },
      {
        shortcode: 'AlreadyPub01',
        url: 'https://www.instagram.com/reel/AlreadyPub01/',
        timestamp: '2026-12-08T06:29:00.000Z',
        duration: 15,
        videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/AlreadyPub01.mp4',
      },
    ];
    for (let i = 1; i <= 10; i++) {
      batchItems.push({
        shortcode: `FloodReel${String(i).padStart(2, '0')}`,
        url: `https://www.instagram.com/reel/FloodReel${String(i).padStart(2, '0')}/`,
        timestamp: `2026-12-08T05:${String(i).padStart(2, '0')}:00.000Z`,
        duration: 15,
        videoUrl: `https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/FloodReel${String(i).padStart(2, '0')}.mp4`,
      });
    }

    await NewReelMonitorService.processDatasetItems(batchItems, {
      source,
      apifyAccountId: apifyAccount.id,
      runId: 'run_flood_1',
      datasetId: 'ds_flood_1',
      workflow: 'NEW_REEL_MONITOR',
    });

    const bridgeFlood = await AutomaticPipelineService.bridgeNewMasterReelsToJobs({ nowMs: slot1IstMs });
    check(
      bridgeFlood.bridgedCount === 2,
      `Per-tick bridge bounded to 2 newest reels despite 10 candidates (got ${bridgeFlood.bridgedCount})`
    );
    const j10 = await Repository.getUploadJobByShortcode('FloodReel10');
    const j09 = await Repository.getUploadJobByShortcode('FloodReel09');
    const j01 = await Repository.getUploadJobByShortcode('FloodReel01');
    const termJob = await Repository.getUploadJobByShortcode('TermFail01');
    check(
      Boolean(j10 && j09 && !j01),
      'Bridged strictly newest-first (FloodReel10 & FloodReel09 bridged, FloodReel01 deferred)'
    );
    check(
      termJob?.status === 'FAILED' && !(await Repository.getUploadJobByShortcode('AlreadyPub01')),
      'Skipped terminal FAILED job without reopening and skipped upload_registry PUBLISHED shortcode'
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 5: PipelineService.runSync skips APIFY_MONITOR / linked_instagram_source_id profiles
  // ---------------------------------------------------------------------------
  console.log('\n[Test 5] PipelineService.runSync skips Apify-linked profiles...');
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true });
    await seedApifyAndSource();

    let webProbeCalled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      webProbeCalled = true;
      return new Response('<html></html>', { status: 200 });
    }) as typeof fetch;

    try {
      const syncRes = await PipelineService.runSync({ force: true });
      check(
        syncRes.profilesChecked === 0 &&
          !webProbeCalled &&
          syncRes.details.some((d) => d.includes('Skipped legacy public web probe')),
        'PipelineService.runSync skipped Apify-managed profile without invoking StandardPublicWebAdapter'
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 6: Publishing controls OFF (0/0/0) or PASSIVE_STAGING_MODE block discovery, bridge & uploads
  // ---------------------------------------------------------------------------
  console.log('\n[Test 6] Controls OFF & PASSIVE_STAGING_MODE gates...');
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: false, scheduleEnabled: false });
    const { source, apifyAccount } = await seedApifyAndSource();
    await NewReelMonitorService.processDatasetItems(
      [
        {
          shortcode: 'PausedReel01',
          url: 'https://www.instagram.com/reel/PausedReel01/',
          timestamp: '2026-12-08T06:00:00.000Z',
          duration: 15,
          videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/PausedReel01.mp4',
        },
      ],
      {
        source,
        apifyAccountId: apifyAccount.id,
        runId: 'run_paused_1',
        datasetId: 'ds_paused_1',
        workflow: 'NEW_REEL_MONITOR',
      }
    );

    let apifyOrUploadCalled = false;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      // Read-only OAuth renewal monitor checks Drive about & YouTube channels independently of publishing gate
      if (u.includes('googleapis.com/drive/v3/about') || u.includes('googleapis.com/youtube/v3/channels')) {
        return new Response(JSON.stringify({ items: [{ id: 'UC_TEST_11L1' }], storageQuota: {} }), { status: 200 });
      }
      apifyOrUploadCalled = true;
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    try {
      const offRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs },
        {
          ENVIRONMENT: 'production',
          ENABLE_APIFY_MONITOR_CRON: 'true',
          NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
        }
      );
      check(
        !offRes.executed &&
          offRes.gateCode === 'PAUSED' &&
          !(await Repository.getUploadJobByShortcode('PausedReel01')) &&
          !apifyOrUploadCalled,
        '0/0/0 paused controls blocked polling, bridging, and uploads'
      );

      // Even if schedule is ON, automation_settings.is_enabled=0 blocks bridging & Apify polling
      await seedGoogleCredsAndSettings({ automationEnabled: false, scheduleEnabled: true });
      const autoOffRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs },
        {
          ENVIRONMENT: 'production',
          ENABLE_APIFY_MONITOR_CRON: 'true',
          NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
        }
      );
      check(
        autoOffRes.bridgeSummary === undefined &&
          autoOffRes.apifyPollSummary === undefined &&
          !(await Repository.getUploadJobByShortcode('PausedReel01')) &&
          !apifyOrUploadCalled,
        'automation_settings.is_enabled=0 blocked bridging and Apify polling'
      );

      // PASSIVE_STAGING_MODE=true short-circuits even when DB flags are ON
      await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true });
      process.env.PASSIVE_STAGING_MODE = 'true';
      const stagingRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: slot1IstMs },
        {
          ENVIRONMENT: 'staging',
          PASSIVE_STAGING_MODE: 'true',
          DISABLE_SCHEDULED_POLLING: 'true',
          DISABLE_AUTOMATIC_UPLOADS: 'true',
        }
      );
      check(
        stagingRes.mode === 'STAGING_PASSIVE' &&
          !stagingRes.executed &&
          !(await Repository.getUploadJobByShortcode('PausedReel01')) &&
          !apifyOrUploadCalled,
        'PASSIVE_STAGING_MODE blocked polling, bridging, and uploads'
      );
    } finally {
      delete process.env.PASSIVE_STAGING_MODE;
      globalThis.fetch = origFetch;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 7: wrangler.jsonc vars & /api/webhooks/apify signature security
  // ---------------------------------------------------------------------------
  console.log('\n[Test 7] wrangler.jsonc config & /api/webhooks/apify signature security...');
  {
    const wranglerRaw = fs.readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf8');
    const wrangler = JSON.parse(wranglerRaw);
    check(
      wrangler.vars?.NEXT_PUBLIC_APP_URL === 'https://autoshorts.abishekabishek6660.workers.dev' &&
        wrangler.vars?.ENABLE_APIFY_MONITOR_CRON === 'true' &&
        wrangler.vars?.GEMINI_MODEL === 'gemini-3.8-flash' &&
        wrangler.vars?.ENABLE_DRIVE_SHORTS_SCHEDULER === undefined,
      'wrangler.jsonc Production vars set NEXT_PUBLIC_APP_URL, ENABLE_APIFY_MONITOR_CRON, GEMINI_MODEL without competing Drive scheduler'
    );
    check(
      wrangler.env?.staging?.vars?.PASSIVE_STAGING_MODE === 'true' &&
        wrangler.env?.staging?.vars?.DISABLE_SCHEDULED_POLLING === 'true' &&
        wrangler.env?.staging?.vars?.DISABLE_AUTOMATIC_UPLOADS === 'true' &&
        wrangler.env?.staging?.vars?.ENABLE_APIFY_MONITOR_CRON === undefined,
      'wrangler.jsonc Staging vars remain strictly passive'
    );

    // Webhook security: incomplete ?sig without sourceId/accountId must return 401
    const incompleteSigRes = await apifyWebhookRoute.POST(
      new NextRequest('https://localhost/api/webhooks/apify?sig=forged_only', {
        method: 'POST',
        body: JSON.stringify({}),
      })
    );
    check(incompleteSigRes.status === 401, 'Webhook rejects ?sig without sourceId/accountId with HTTP 401');

    const emptySigRes = await apifyWebhookRoute.POST(
      new NextRequest('https://localhost/api/webhooks/apify?sourceId=s1&accountId=a1&sig=', {
        method: 'POST',
        body: JSON.stringify({}),
      })
    );
    check(emptySigRes.status === 401, 'Webhook rejects empty ?sig= with HTTP 401');

    const validSig = signApifyWebhookToken('s1', 'a1')!;
    const validSigRes = await apifyWebhookRoute.POST(
      new NextRequest(
        `https://localhost/api/webhooks/apify?sourceId=s1&accountId=a1&sig=${encodeURIComponent(validSig)}`,
        {
          method: 'POST',
          body: JSON.stringify({ eventType: 'ACTOR.RUN.SUCCEEDED', eventData: { actorRunId: '{{resource.id}}' } }),
        }
      )
    );
    check(validSigRes.status === 200, 'Webhook accepts valid HMAC-signed callback');
  }

  // ---------------------------------------------------------------------------
  // TEST 8: Phase 11L.3B — directUrls, persistent 0-reel cap, nested unwrap & error-item surfacing
  // ---------------------------------------------------------------------------
  console.log('\n[Test 8] Phase 11L.3B Apify directUrls, 0-reel cap, nested unwrap & error surfacing...');
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true });
    const prevRunIso = '2026-12-08T16:00:54.000Z';
    const { source, apifyAccount } = await seedApifyAndSource({
      maxBatchSize: 50,
      lastMonitoredAt: prevRunIso,
    });
    // Simulate prior 0-reel poll where both last_monitored_at and last_successful_at are non-null
    await Repository.updateInstagramSource(source.id, {
      last_successful_at: '2026-12-08T16:01:11.862Z',
      total_reels_discovered: 0,
    });

    const capturedInputs: any[] = [];
    const mockFetch: typeof fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('api.apify.com/v2/acts/') && u.includes('/runs')) {
        capturedInputs.push(JSON.parse(String(init?.body || '{}')));
        return new Response(
          JSON.stringify({
            data: {
              id: `run_11l3b_${capturedInputs.length}`,
              actId: 'apify/instagram-scraper',
              status: 'RUNNING',
              defaultDatasetId: `ds_11l3b_${capturedInputs.length}`,
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes('api.apify.com/v2/datasets/ds_err/items')) {
        return new Response(
          JSON.stringify([
            {
              error: 'no_items',
              errorDescription: 'Empty or restricted page returned by scraper (no_items).',
            },
          ]),
          { status: 200 }
        );
      }
      return new Response('[]', { status: 200 });
    }) as typeof fetch;

    const triggerRes1 = await NewReelMonitorService.triggerMonitoringRun(source.id, {
      fetchFn: mockFetch,
      nowMs: Date.parse('2026-12-08T22:30:00.000Z'),
    });
    check(triggerRes1.success, 'triggerMonitoringRun succeeds with prior 0-reel timestamps');
    check(
      Array.isArray(capturedInputs[0]?.directUrls) &&
        capturedInputs[0].directUrls[0] === source.profile_url &&
        capturedInputs[0]?.profiles === undefined &&
        capturedInputs[0]?.resultsType === 'reels' &&
        capturedInputs[0]?.resultsLimit === 5,
      `0-reel source keeps resultsLimit=5 and directUrls even with non-null last_monitored_at/last_successful_at (got limit=${capturedInputs[0]?.resultsLimit})`
    );

    // Clear last_successful_at to verify error-only dataset does NOT stamp last_successful_at
    await Repository.updateInstagramSource(source.id, {
      last_successful_at: null,
      last_error: null,
    });
    const errWebhookRes = await NewReelMonitorService.handleWebhookPayload(
      {
        eventType: 'ACTOR.RUN.SUCCEEDED',
        eventData: {
          actorRunId: 'run_err_only_11l3b',
          defaultDatasetId: 'ds_err',
        },
      },
      { sourceId: source.id, accountId: apifyAccount.id, fetchFn: mockFetch }
    );
    const sourceAfterErr = await Repository.getInstagramSource(source.id);
    const webhookEventErr = await Repository.getApifyWebhookEvent('wh_run_err_only_11l3b');
    check(
      !errWebhookRes.success &&
        errWebhookRes.result?.success === false &&
        Boolean(sourceAfterErr?.last_error?.includes('Empty or restricted page')) &&
        sourceAfterErr?.last_successful_at === null &&
        webhookEventErr?.processing_status === 'FAILED',
      'Error-only Apify dataset surfaces sanitized error to source.last_error & webhook FAILED without stamping last_successful_at'
    );

    // Nested latestPosts / reels unwrapping
    const freshSource = (await Repository.getInstagramSource(source.id))!;
    const nestedDiscovery = await NewReelMonitorService.processDatasetItems(
      [
        {
          username: 'zackdfilms',
          latestPosts: [
            {
              shortcode: 'NestedReel01',
              url: 'https://www.instagram.com/reel/NestedReel01/',
              videoUrl: 'https://instagram.fdel11-1.fna.fbcdn.net/v/nested1.mp4',
              duration: 24,
              caption: 'Nested latestPosts item',
            },
          ],
          reels: [
            {
              shortcode: 'NestedReel02',
              url: 'https://www.instagram.com/reel/NestedReel02/',
              videoUrl: 'https://instagram.fdel11-1.fna.fbcdn.net/v/nested2.mp4',
              duration: 31,
              caption: 'Nested reels array item',
            },
          ],
        } as any,
      ],
      {
        source: freshSource,
        apifyAccountId: apifyAccount.id,
        runId: 'run_nested_11l3b',
        datasetId: 'ds_nested_11l3b',
      }
    );
    const n1 = await Repository.getMasterReelByShortcode('NestedReel01');
    const n2 = await Repository.getMasterReelByShortcode('NestedReel02');
    check(
      nestedDiscovery.success &&
        nestedDiscovery.newlyDiscoveredCount === 2 &&
        Boolean(n1) &&
        Boolean(n2) &&
        n1?.rights_confirmed === false &&
        n2?.rights_confirmed === false,
      'processDatasetItems unwraps nested latestPosts and reels arrays while keeping rights_confirmed=false'
    );

    // Once total_reels_discovered > 0, next run expands resultsLimit to max_batch_size (50)
    const triggerRes2 = await NewReelMonitorService.triggerMonitoringRun(source.id, {
      fetchFn: mockFetch,
      nowMs: Date.parse('2026-12-09T04:30:00.000Z'),
    });
    check(
      triggerRes2.success && capturedInputs[1]?.resultsLimit === 50,
      `Subsequent poll after discovering Reels expands resultsLimit to 50 (got ${capturedInputs[1]?.resultsLimit})`
    );
  }

  // ---------------------------------------------------------------------------
  // TEST 9: Phase 11L.6A — Decouple Apify discovery & master_reels bridging from publish-slot hold
  // ---------------------------------------------------------------------------
  console.log('\n[Test 9] Phase 11L.6A discovery/bridge decoupled from BEFORE_FIRST_SLOT & DAILY_CAP_REACHED...');
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true, dailyTarget: 2 });
    const { source, apifyAccount } = await seedApifyAndSource({ maxBatchSize: 50 });

    await Repository.upsertSourceAuthorization({
      sourceHandleOrUrl: 'zackdfilms',
      authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
      authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
      operatorIdentity: 'operator-admin',
      auditEvidence: 'Operator-confirmed explicit creator authorization for @zackdfilms.',
      expiresAt: '2027-03-08T23:59:59.000Z',
    });

    // Seed 1 pending master_reels item to test bridging during BEFORE_FIRST_SLOT (22:30 UTC = 04:00 IST)
    await NewReelMonitorService.processDatasetItems(
      [
        {
          shortcode: 'PreSlotBridge01',
          url: 'https://www.instagram.com/reel/PreSlotBridge01/',
          caption: 'Overnight pre-slot discovery reel',
          timestamp: '2026-12-08T22:00:00.000Z',
          duration: 21,
          videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/PreSlotBridge01.mp4?oe=6B999999',
        },
      ],
      {
        source,
        apifyAccountId: apifyAccount.id,
        runId: 'run_preslot_seed',
        datasetId: 'ds_preslot_seed',
      }
    );

    let apifyCalls = 0;
    let publishCalls = 0;
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (url: string | URL) => {
      const u = String(url);
      if (u.includes('googleapis.com/drive/v3/about') || u.includes('googleapis.com/youtube/v3/channels')) {
        return new Response(JSON.stringify({ items: [{ id: 'UC_TEST_11L1' }], storageQuota: {} }), { status: 200 });
      }
      if (u.includes('api.apify.com/v2/acts/') && u.includes('/runs')) {
        apifyCalls++;
        return new Response(
          JSON.stringify({
            data: {
              id: `run_11l6a_${apifyCalls}`,
              actId: 'apify/instagram-scraper',
              status: 'RUNNING',
              defaultDatasetId: `ds_11l6a_${apifyCalls}`,
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes('www.googleapis.com/upload/') || u.includes('instagram.fmaa12-3.fna.fbcdn.net')) {
        publishCalls++;
        return new Response('{}', { status: 500 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    try {
      // 1) BEFORE_FIRST_SLOT (2026-12-08T22:30:00Z = 2026-12-09 04:00 AM IST):
      //    Discovery & bridging MUST run, while publishing remains HELD_GATE (0 publish calls).
      const preSlotMs = Date.parse('2026-12-08T22:30:00.000Z');
      const preSlotRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: preSlotMs },
        {
          ENVIRONMENT: 'production',
          ENABLE_APIFY_MONITOR_CRON: 'true',
          NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
        }
      );
      const bridgedPreSlot = await Repository.getUploadJobByShortcode('PreSlotBridge01');
      check(
        preSlotRes.mode === 'HELD_GATE' &&
          !preSlotRes.executed &&
          preSlotRes.gateCode === 'BEFORE_FIRST_SLOT' &&
          apifyCalls === 1 &&
          preSlotRes.apifyPollSummary?.triggered === 1 &&
          preSlotRes.bridgeSummary?.bridgedCount === 1 &&
          bridgedPreSlot?.status === 'RECEIVED' &&
          bridgedPreSlot?.rights_confirmed === false &&
          publishCalls === 0,
        'BEFORE_FIRST_SLOT runs Apify discovery + <=2 bridging while holding Drive/YouTube publishing (0 publish calls)'
      );

      // 2) DAILY_CAP_REACHED: discovery & bridging still run (with 0 publish calls)
      await Repository.updateInstagramSource(source.id, { last_monitored_at: null });
      await NewReelMonitorService.processDatasetItems(
        [
          {
            shortcode: 'DailyCapBridge01',
            url: 'https://www.instagram.com/reel/DailyCapBridge01/',
            caption: 'Post daily cap reel',
            timestamp: '2026-12-09T14:00:00.000Z',
            duration: 19,
            videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/DailyCapBridge01.mp4?oe=6B999999',
          },
        ],
        {
          source,
          apifyAccountId: apifyAccount.id,
          runId: 'run_cap_seed',
          datasetId: 'ds_cap_seed',
        }
      );
      await Repository.addUploadJob({
        reel_id: 'reel_CapPub01',
        shortcode: 'CapPub01',
        original_reel_url: 'https://www.instagram.com/reel/CapPub01/',
        caption: 'Cap slot 1',
        account_username: 'zackdfilms',
        status: 'COMPLETED',
        rights_confirmed: true,
        rights_status: 'CONFIRMED',
        youtube_video_id: 'yt_cap_1',
        completed_at: '2026-12-09T06:35:00.000Z',
      });
      await Repository.addUploadJob({
        reel_id: 'reel_CapPub02',
        shortcode: 'CapPub02',
        original_reel_url: 'https://www.instagram.com/reel/CapPub02/',
        caption: 'Cap slot 2',
        account_username: 'zackdfilms',
        status: 'COMPLETED',
        rights_confirmed: true,
        rights_status: 'CONFIRMED',
        youtube_video_id: 'yt_cap_2',
        completed_at: '2026-12-09T13:05:00.000Z',
      });
      const dailyCapRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: Date.parse('2026-12-09T15:00:00.000Z') },
        {
          ENVIRONMENT: 'production',
          ENABLE_APIFY_MONITOR_CRON: 'true',
          NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
        }
      );
      const bridgedCap = await Repository.getUploadJobByShortcode('DailyCapBridge01');
      check(
        dailyCapRes.mode === 'HELD_GATE' &&
          !dailyCapRes.executed &&
          dailyCapRes.gateCode === 'DAILY_CAP_REACHED' &&
          apifyCalls === 2 &&
          dailyCapRes.bridgeSummary?.bridgedCount === 1 &&
          bridgedCap?.status === 'RECEIVED' &&
          publishCalls === 0,
        'DAILY_CAP_REACHED still executes due Apify discovery + bridging while keeping 0 publish calls'
      );

      // 3) Hard kill-switches (is_enabled=0, PASSIVE_STAGING_MODE=true, DISABLE_SCHEDULED_POLLING=true) block ALL 3 phases
      await Repository.updateInstagramSource(source.id, { last_monitored_at: null });
      await NewReelMonitorService.processDatasetItems(
        [
          {
            shortcode: 'KillSwitchReel01',
            url: 'https://www.instagram.com/reel/KillSwitchReel01/',
            timestamp: '2026-12-09T15:10:00.000Z',
            duration: 18,
            videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/KillSwitchReel01.mp4?oe=6B999999',
          },
        ],
        { source, apifyAccountId: apifyAccount.id, runId: 'run_ks', datasetId: 'ds_ks' }
      );

      await Repository.updateAutomationSettings({ is_enabled: false });
      const autoDisabledRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: Date.parse('2026-12-09T15:30:00.000Z') },
        {
          ENVIRONMENT: 'production',
          ENABLE_APIFY_MONITOR_CRON: 'true',
          NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
        }
      );
      check(
        apifyCalls === 2 &&
          autoDisabledRes.apifyPollSummary === undefined &&
          autoDisabledRes.bridgeSummary === undefined &&
          !(await Repository.getUploadJobByShortcode('KillSwitchReel01')) &&
          publishCalls === 0,
        'automation_settings.is_enabled=0 blocks discovery, bridging, and publishing'
      );

      await Repository.updateAutomationSettings({ is_enabled: true });
      const disablePollingRes = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: Date.parse('2026-12-09T16:00:00.000Z') },
        {
          ENVIRONMENT: 'production',
          DISABLE_SCHEDULED_POLLING: 'true',
          PASSIVE_STAGING_MODE: 'true',
          DISABLE_AUTOMATIC_UPLOADS: 'true',
          ENABLE_APIFY_MONITOR_CRON: 'true',
        }
      );
      check(
        disablePollingRes.mode === 'STAGING_PASSIVE' &&
          !disablePollingRes.executed &&
          apifyCalls === 2 &&
          !(await Repository.getUploadJobByShortcode('KillSwitchReel01')) &&
          publishCalls === 0,
        'PASSIVE_STAGING_MODE / DISABLE_SCHEDULED_POLLING blocks discovery, bridging, and publishing'
      );
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4) Allowed slot (12:05 IST on fresh day) runs discovery, bridging, AND end-to-end Drive/YouTube publishing
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true, dailyTarget: 2 });
    const { source: s4, apifyAccount: a4 } = await seedApifyAndSource({ maxBatchSize: 50 });
    await Repository.upsertSourceAuthorization({
      sourceHandleOrUrl: 'zackdfilms',
      authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
      authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
      operatorIdentity: 'operator-admin',
      auditEvidence: 'Operator-confirmed explicit creator authorization for @zackdfilms.',
      expiresAt: '2027-03-08T23:59:59.000Z',
    });
    await NewReelMonitorService.processDatasetItems(
      [
        {
          shortcode: 'AllowedSlotReel01',
          url: 'https://www.instagram.com/reel/AllowedSlotReel01/',
          caption: 'Slot 1 full flow test',
          timestamp: '2026-12-09T06:00:00.000Z',
          duration: 18,
          videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/AllowedSlotReel01.mp4?oe=6B999999',
        },
      ],
      { source: s4, apifyAccountId: a4.id, runId: 'run_slot1_full', datasetId: 'ds_slot1_full' }
    );

    let slot1Apify = 0;
    let slot1Yt = 0;
    globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('api.apify.com/v2/acts/') && u.includes('/runs')) {
        slot1Apify++;
        return new Response(
          JSON.stringify({ data: { id: 'run_slot1_poll', actId: 'apify/instagram-scraper', status: 'RUNNING', defaultDatasetId: 'ds_slot1_poll' } }),
          { status: 200 }
        );
      }
      if (u.includes('fbcdn.net')) {
        if (init?.method === 'HEAD') {
          return new Response(null, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) } });
        }
        const range = (init?.headers as Record<string, string> | undefined)?.Range || '';
        return new Response(validMp4, {
          status: range ? 206 : 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(validMp4.length),
            ...(range ? { 'Content-Range': `bytes 0-${validMp4.length - 1}/${validMp4.length}` } : {}),
          },
        });
      }
      if (u.includes('googleapis.com/drive/v3/files') && (!init?.method || init.method === 'GET' || init.method === 'HEAD')) {
        if (u.includes('alt=media')) {
          if (init?.method === 'HEAD') {
            return new Response(null, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) } });
          }
          return new Response(validMp4, { status: 200, headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) } });
        }
        if (u.includes('vnd.google-apps.folder')) {
          return new Response(JSON.stringify({ files: [{ id: 'folder_11l1', name: 'Instagram Reels Backup' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ id: 'drv_11l6a_1', name: 'reel.mp4', mimeType: 'video/mp4', size: String(validMp4.length), trashed: false }), { status: 200 });
      }
      if (u.includes('googleapis.com/upload/drive/v3/files')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/s11l6a' } });
      }
      if (u.startsWith('https://upload.drive.test/')) {
        return new Response(JSON.stringify({ id: 'drv_11l6a_1', webViewLink: 'https://drive.google.com/file/d/drv_11l6a_1/view', size: String(validMp4.length) }), { status: 200 });
      }
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://upload.gemini.test/f11l6a' } });
      }
      if (u.startsWith('https://upload.gemini.test/')) {
        return new Response(
          JSON.stringify({ file: { name: 'files/mock_11l6a', uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_11l6a', mimeType: 'video/mp4', state: 'ACTIVE' } }),
          { status: 200 }
        );
      }
      if (u.includes('generativelanguage.googleapis.com/v1beta/files/mock_11l6a')) {
        return new Response(
          JSON.stringify({ name: 'files/mock_11l6a', uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_11l6a', mimeType: 'video/mp4', state: 'ACTIVE' }),
          { status: 200 }
        );
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: 'Allowed Slot Physics Short #shorts',
                        caption: 'Pressure physics explained visually',
                        description: 'Original educational commentary exploring liquid mechanics in clear visual detail. #shorts #science',
                        hashtags: ['#shorts', '#science', '#facts'],
                        keywords: ['science', 'physics', 'shorts', 'facts', 'learning'],
                        category: 'Science & Technology',
                        categoryId: '28',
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
      if (u.includes('googleapis.com/upload/youtube/v3/videos')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/yt11l6a' } });
      }
      if (u.startsWith('https://upload.youtube.test/')) {
        slot1Yt++;
        return new Response(JSON.stringify({ id: 'yt_11l6a_1' }), { status: 200 });
      }
      if (u.includes('youtube/v3/videos')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'yt_11l6a_1',
                status: { uploadStatus: 'processed', privacyStatus: 'public' },
                processingDetails: { processingStatus: 'succeeded' },
                contentDetails: { duration: 'PT18S' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes('googleapis.com/drive/v3/about') || u.includes('googleapis.com/youtube/v3/channels')) {
        return new Response(JSON.stringify({ items: [{ id: 'UC_TEST_11L1' }], storageQuota: {} }), { status: 200 });
      }
      return new Response('{}', { status: 200 });
    }) as typeof fetch;

    try {
      const slot1Full = await ScheduledCronService.executeScheduledEvent(
        { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: Date.parse('2026-12-09T06:35:00.000Z') },
        {
          ENVIRONMENT: 'production',
          ENABLE_APIFY_MONITOR_CRON: 'true',
          NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
        }
      );
      const completed11l6a = await Repository.getUploadJobByShortcode('AllowedSlotReel01');
      check(
        slot1Full.mode === 'PRODUCTION_ACTIVE' &&
          slot1Full.executed &&
          slot1Apify === 1 &&
          slot1Full.bridgeSummary?.bridgedCount === 1 &&
          slot1Yt === 1 &&
          completed11l6a?.status === 'COMPLETED' &&
          completed11l6a?.youtube_video_id === 'yt_11l6a_1',
        'Allowed Slot 1 executes discovery, bridging, AND Drive -> Gemini -> YouTube publish end-to-end'
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  // ---------------------------------------------------------------------------
  // TEST 10: Phase 11L.7A — globalThis.fetch binding, FAILED_RETRYING Drive reuse,
  //          atomic D1 lock + 1-job-per-tick cap, queue backlog cap, single cron
  // ---------------------------------------------------------------------------
  console.log(
    '\n[Test 10] Phase 11L.7A strict globalThis.fetch, FAILED_RETRYING Drive reuse, atomic lock & 1-job cap...'
  );
  {
    makeFreshDb();
    await seedGoogleCredsAndSettings({ automationEnabled: true, scheduleEnabled: true, dailyTarget: 2 });
    const { source, apifyAccount } = await seedApifyAndSource({ maxBatchSize: 50 });
    await Repository.upsertSourceAuthorization({
      sourceHandleOrUrl: 'zackdfilms',
      authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
      authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
      operatorIdentity: 'operator-admin',
      auditEvidence: 'Operator-confirmed explicit creator authorization for @zackdfilms.',
      expiresAt: '2027-03-08T23:59:59.000Z',
    });

    // Seed two active non-terminal upload_jobs:
    //  1) FAILED_RETRYING with an existing drive_file_id (must be prioritized and skip IG/Drive upload)
    //  2) RECEIVED without drive_file_id (must wait for a future tick because maxJobsPerTick=1)
    await Repository.addUploadJob({
      id: 'job_retry_drv_1',
      reel_id: 'reel_RetryDrive01',
      shortcode: 'RetryDrive01',
      original_reel_url: 'https://www.instagram.com/reel/RetryDrive01/',
      drive_file_id: 'drv_existing_retry_1',
      drive_file_url: 'https://drive.google.com/file/d/drv_existing_retry_1/view',
      caption: 'Original caption about deep sea currents',
      rights_status: 'PENDING_RIGHTS_REVIEW',
      rights_confirmed: false,
      status: 'FAILED_RETRYING',
      account_username: 'zackdfilms',
      retry_count: 1,
      error_details: '[AI_METADATA_HOLD] Illegal invocation',
      next_retry_at: '2026-12-09T06:34:00.000Z',
    });

    await Repository.addUploadJob({
      id: 'job_fresh_ig_2',
      reel_id: 'reel_FreshQueue02',
      shortcode: 'FreshQueue02',
      original_reel_url: 'https://www.instagram.com/reel/FreshQueue02/',
      caption: 'Fresh queue reel waiting next slot',
      rights_status: 'RIGHTS_CONFIRMED',
      rights_confirmed: true,
      status: 'RECEIVED',
      account_username: 'zackdfilms',
      retry_count: 0,
    });

    // Also seed an eligible NEW_REEL_MONITOR master_reel; queue backlog cap (<=2 active) must keep it unbridged
    await NewReelMonitorService.processDatasetItems(
      [
        {
          shortcode: 'BacklogHeld03',
          url: 'https://www.instagram.com/reel/BacklogHeld03/',
          caption: 'Should not flood queue while 2 active jobs exist',
          timestamp: '2026-12-09T06:15:00.000Z',
          duration: 19,
          videoUrl: 'https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/BacklogHeld03.mp4?oe=6B999999',
        },
      ],
      { source, apifyAccountId: apifyAccount.id, runId: 'run_backlog', datasetId: 'ds_backlog' }
    );

    const origFetch = globalThis.fetch;
    let igOrCdnFetches = 0;
    let driveUploadStarts = 0;
    let geminiCalls = 0;
    let ytUploads = 0;

    function strictGlobalFetch(this: unknown, url: RequestInfo | URL, init?: RequestInit): Promise<Response> {
      if (this !== globalThis) {
        return Promise.reject(
          new TypeError('Illegal invocation: function called with incorrect this reference')
        );
      }
      const u = String(url);
      if (u.includes('instagram.com') || u.includes('fbcdn.net')) {
        igOrCdnFetches++;
        return Promise.resolve(new Response('unexpected IG/CDN fetch', { status: 500 }));
      }
      if (u.includes('googleapis.com/upload/drive/v3/files')) {
        driveUploadStarts++;
        return Promise.resolve(new Response('unexpected Drive upload', { status: 500 }));
      }
      if (u.includes('googleapis.com/drive/v3/files')) {
        if (u.includes('alt=media')) {
          if (init?.method === 'HEAD') {
            return Promise.resolve(
              new Response(null, {
                status: 200,
                headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
              })
            );
          }
          return Promise.resolve(
            new Response(validMp4, {
              status: 200,
              headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
            })
          );
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'drv_existing_retry_1',
              name: 'RetryDrive01.mp4',
              mimeType: 'video/mp4',
              size: String(validMp4.length),
              trashed: false,
            }),
            { status: 200 }
          )
        );
      }
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return Promise.resolve(
          new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://upload.gemini.test/strict' } })
        );
      }
      if (u.startsWith('https://upload.gemini.test/')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              file: {
                name: 'files/mock_strict',
                uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_strict',
                mimeType: 'video/mp4',
                state: 'ACTIVE',
              },
            }),
            { status: 200 }
          )
        );
      }
      if (u.includes('generativelanguage.googleapis.com/v1beta/files/mock_strict')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              name: 'files/mock_strict',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_strict',
              mimeType: 'video/mp4',
              state: 'ACTIVE',
            }),
            { status: 200 }
          )
        );
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        geminiCalls++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: JSON.stringify({
                          title: 'Deep Ocean Currents Explained #shorts',
                          caption: 'Thermohaline flow science',
                          description:
                            'Original scientific breakdown of deep ocean density currents and global heat transport. #shorts #science',
                          hashtags: ['#shorts', '#science', '#ocean'],
                          keywords: ['ocean', 'currents', 'physics', 'shorts', 'science'],
                          category: 'Science & Technology',
                          categoryId: '28',
                        }),
                      },
                    ],
                  },
                },
              ],
            }),
            { status: 200 }
          )
        );
      }
      if (u.includes('googleapis.com/upload/youtube/v3/videos')) {
        return Promise.resolve(
          new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/retry_1' } })
        );
      }
      if (u.startsWith('https://upload.youtube.test/')) {
        ytUploads++;
        return Promise.resolve(new Response(JSON.stringify({ id: 'yt_retry_drv_1' }), { status: 200 }));
      }
      if (u.includes('youtube/v3/videos')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  id: 'yt_retry_drv_1',
                  status: { uploadStatus: 'processed', privacyStatus: 'public' },
                  processingDetails: { processingStatus: 'succeeded' },
                  contentDetails: { duration: 'PT18S' },
                },
              ],
            }),
            { status: 200 }
          )
        );
      }
      if (u.includes('googleapis.com/drive/v3/about') || u.includes('googleapis.com/youtube/v3/channels')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: 'UC_TEST_11L1' }], storageQuota: {} }), { status: 200 })
        );
      }
      if (u.includes('api.apify.com/v2/acts/') && u.includes('/runs')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              data: { id: 'run_lock_test', actId: 'apify/instagram-scraper', status: 'RUNNING', defaultDatasetId: 'ds_lock' },
            }),
            { status: 200 }
          )
        );
      }
      return Promise.resolve(new Response('{}', { status: 200 }));
    }

    globalThis.fetch = strictGlobalFetch as unknown as typeof fetch;
    try {
      // 1) Direct Gemini multimodal call under strict `this === globalThis` enforcement (both default fetch & passed fetch)
      const directMetaDefault = await GeminiVideoAiService.analyzeDriveVideo({
        driveFileId: 'drv_existing_retry_1',
        driveFileName: 'RetryDrive01.mp4',
        driveAccessToken: 'tok_drv_strict',
        geminiApiKey: 'key_gem_strict',
        forceRegenerate: true,
        persistToDriveQueueCache: false,
      });
      const directMetaPassed = await GeminiVideoAiService.analyzeDriveVideo({
        driveFileId: 'drv_existing_retry_1',
        driveFileName: 'RetryDrive01.mp4',
        driveAccessToken: 'tok_drv_strict',
        geminiApiKey: 'key_gem_strict',
        forceRegenerate: true,
        persistToDriveQueueCache: false,
        fetchFn: globalThis.fetch,
      });
      check(
        directMetaDefault.title.includes('Deep Ocean Currents') &&
          directMetaPassed.title.includes('Deep Ocean Currents') &&
          geminiCalls === 2,
        'GeminiVideoAiService never throws Illegal invocation under strict this === globalThis enforcement'
      );

      // Mark source recently polled so concurrent executeScheduledEvent focuses on locking & publish budget
      await Repository.updateInstagramSource(source.id, {
        last_monitored_at: '2026-12-09T06:15:00.000Z',
        last_successful_at: '2026-12-09T06:15:00.000Z',
      });

      // 2) Concurrent overlapping cron invocations: atomic D1 lock must let 1 proceed & 1 return LOCKED
      const [resA, resB] = await Promise.all([
        ScheduledCronService.executeScheduledEvent(
          { cron: '*/30 * * * *', type: 'scheduled', scheduledTime: Date.parse('2026-12-09T06:35:00.000Z') },
          {
            ENVIRONMENT: 'production',
            ENABLE_APIFY_MONITOR_CRON: 'true',
            NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
          }
        ),
        ScheduledCronService.executeScheduledEvent(
          { cron: '30 6,13 * * *', type: 'scheduled', scheduledTime: Date.parse('2026-12-09T06:35:00.000Z') },
          {
            ENVIRONMENT: 'production',
            ENABLE_APIFY_MONITOR_CRON: 'true',
            NEXT_PUBLIC_APP_URL: 'https://autoshorts.abishekabishek6660.workers.dev',
          }
        ),
      ]);

      const results = [resA, resB];
      const winner = results.find((r) => r.executed === true);
      const locked = results.find((r) => r.executed === false && r.gateCode === 'LOCKED');

      const retryJobAfter = await Repository.getUploadJobByShortcode('RetryDrive01');
      const freshJobAfter = await Repository.getUploadJobByShortcode('FreshQueue02');
      const backlogJobAfter = await Repository.getUploadJobByShortcode('BacklogHeld03');
      const automationAfter = await Repository.getAutomationSettings();

      const test10Pass =
        Boolean(winner) &&
        Boolean(locked) &&
        winner?.autoTick?.advancedCount === 1 &&
        winner?.bridgeSummary?.bridgedCount === 0 &&
        igOrCdnFetches === 0 &&
        driveUploadStarts === 0 &&
        ytUploads === 1 &&
        retryJobAfter?.status === 'COMPLETED' &&
        retryJobAfter?.youtube_video_id === 'yt_retry_drv_1' &&
        freshJobAfter?.status === 'RECEIVED' &&
        !backlogJobAfter &&
        !automationAfter.is_running;
      if (!test10Pass) {
        console.error('TEST 10 DIAGNOSTIC:', {
          winnerExecuted: winner?.executed,
          winnerMode: winner?.mode,
          winnerGate: winner?.gateCode,
          winnerAutoTick: winner?.autoTick,
          winnerBridge: winner?.bridgeSummary,
          lockedFound: Boolean(locked),
          lockedGate: locked?.gateCode,
          igOrCdnFetches,
          driveUploadStarts,
          ytUploads,
          retryStatus: retryJobAfter?.status,
          retryError: retryJobAfter?.error_details,
          retryLastErr: retryJobAfter?.last_error_message,
          freshStatus: freshJobAfter?.status,
          backlogExists: Boolean(backlogJobAfter),
          isRunning: automationAfter.is_running,
        });
      }
      check(
        test10Pass,
        'Concurrent cron enforces atomic D1 LOCKED guard, processes 1 Drive-archived FAILED_RETRYING job without IG/Drive re-upload, keeps backlog <= 2, and releases lock'
      );

      // 3) Verify wrangler.jsonc Production & Staging crons have no redundant 30 6,13 * * * trigger
      const wranglerRaw = fs.readFileSync(path.join(__dirname, '..', 'wrangler.jsonc'), 'utf8');
      const wrangler = JSON.parse(wranglerRaw);
      check(
        Array.isArray(wrangler.triggers?.crons) &&
          wrangler.triggers.crons.length === 1 &&
          wrangler.triggers.crons[0] === '*/30 * * * *' &&
          !wrangler.triggers.crons.includes('30 6,13 * * *') &&
          Array.isArray(wrangler.env?.staging?.triggers?.crons) &&
          wrangler.env.staging.triggers.crons.length === 1 &&
          wrangler.env.staging.triggers.crons[0] === '*/30 * * * *',
        'wrangler.jsonc Production and Staging triggers.crons contain only ["*/30 * * * *"] (no overlapping 30 6,13 * * *)'
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  console.log(`\n🎉 ALL PHASE 11L.1A + 11L.3B + 11L.6A + 11L.7A CHECKS PASSED (${passed} assertions).`);
}

runTests().catch((err) => {
  console.error('Phase 11L.1A test suite failed:', err);
  process.exit(1);
});
