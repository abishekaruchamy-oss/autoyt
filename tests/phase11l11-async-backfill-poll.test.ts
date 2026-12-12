/**
 * tests/phase11l11-async-backfill-poll.test.ts
 *
 * Offline verification suite for AutoShorts Phase 11L.11:
 * 1. Async start returns immediately with { status: 'STARTED', runId } without waiting synchronously.
 * 2. Duplicate start requests while active reuse the active runId (0 duplicate Apify calls).
 * 3. Polling transitions cleanly RUNNING -> COMPLETED, updates cursor/batches/cost/master_reels,
 *    and duplicate poll requests are idempotent (never double-count batches).
 * 4. Stale RUNNING cursors (both untracked > 60s and tracked > 5m TTL) recover cleanly to IDLE.
 * 5. instagram_sources.total_reels_discovered reconciles with master_reels count so dropdown & KPI match.
 * 6. Route handlers (POST/GET .../backfill and POST .../backfill/poll) enforce auth and return expected contracts.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';

import {
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  SESSION_COOKIE_NAME,
  createSessionToken,
} from '../src/lib/auth';
import { encryptToken } from '../src/lib/crypto';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { InstagramSourceService } from '../src/server/services/instagramSourceService';
import { HistoricalBackfillService } from '../src/server/services/historicalBackfillService';
import { OldVideosManagerService } from '../src/server/services/oldVideosManagerService';
import { GET as backfillGet, POST as backfillPost } from '../src/app/api/sources/instagram/[id]/backfill/route';
import { POST as backfillPollPost } from '../src/app/api/sources/instagram/[id]/backfill/poll/route';
import { ApifyAccount } from '../src/types';

function setupFreshDb() {
  const raw = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  raw.exec(schema);
  const d1 = createSqliteD1Adapter(raw as any);
  Repository.resetDemo();
  setD1Database(d1);
  return { raw, d1 };
}

function makeAdminRequest(url: string, method: string, body?: unknown): NextRequest {
  const { token, payload } = createSessionToken();
  const csrf = payload.csrf;
  const headers: Record<string, string> = {
    origin: 'https://autoshorts.example.com',
    cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`,
    [CSRF_HEADER_NAME]: csrf,
  };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  return new NextRequest(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function seedSourceAndApify(suffix: string = '11l11') {
  const nowIso = new Date().toISOString();
  const account: ApifyAccount = {
    id: `apify_${suffix}`,
    account_name: `tfilm-${suffix}`,
    encrypted_api_token: encryptToken('apify_api_test_token_11l11'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 0.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: nowIso,
    updated_at: nowIso,
  };
  await Repository.addApifyAccount(account);

  const source = await InstagramSourceService.createSource({
    profileUrlOrUsername: 'zackdfilms',
    assignedApifyAccountId: account.id,
    monitoringFrequencyHours: 6,
    maxBatchSize: 50,
  });

  return { account, source };
}

async function runTests() {
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef';
  process.env.OAUTH_STATE_SECRET = 'test-oauth-state-secret-11l11';
  process.env.ADMIN_ACCESS_KEY = 'test-admin-key-11l11';
  process.env.ADMIN_SESSION_SECRET = 'test-admin-session-secret-11l11';
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_SCHEDULED_POLLING;
  delete process.env.ENVIRONMENT;

  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11L.11 — ASYNC BACKFILL START-AND-POLL TESTS');
  console.log('================================================================\n');

  try {
    // -------------------------------------------------------------------------
    // Test 1: Async start returns immediately + duplicate click reuses active run
    // -------------------------------------------------------------------------
    console.log('[Test 1] Async start returns immediately & duplicate clicks reuse active runId...');
    {
      setupFreshDb();
      const { source } = await seedSourceAndApify('t1');

      let startCalls = 0;
      let statusCalls = 0;
      let datasetCalls = 0;
      let currentApifyStatus = 'RUNNING';

      const mockItems = [
        {
          id: 'ig_m_1',
          shortcode: 'AsyncReel001',
          url: 'https://www.instagram.com/reel/AsyncReel001/',
          videoUrl: 'https://instagram.fkiv7-1.fna.fbcdn.net/v/async1.mp4',
          caption: 'Old Reel 1',
          timestamp: '2026-10-02T10:00:00.000Z',
          duration: 32,
        },
        {
          id: 'ig_m_2',
          shortcode: 'AsyncReel002',
          url: 'https://www.instagram.com/reel/AsyncReel002/',
          videoUrl: 'https://instagram.fkiv7-1.fna.fbcdn.net/v/async2.mp4',
          caption: 'Old Reel 2',
          timestamp: '2026-10-01T08:00:00.000Z',
          duration: 41,
        },
      ];

      const mockFetch = async (url: string | URL | Request): Promise<Response> => {
        const u = url.toString();
        if (u.includes('/runs') && !u.includes('/actor-runs')) {
          startCalls++;
          return new Response(
            JSON.stringify({
              data: {
                id: 'run_async_001',
                actId: 'apify/instagram-scraper',
                status: 'READY',
                defaultDatasetId: 'ds_async_001',
                startedAt: '2026-12-11T17:35:00.000Z',
              },
            }),
            { status: 201, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (u.includes('/actor-runs/')) {
          statusCalls++;
          return new Response(
            JSON.stringify({
              data: {
                id: 'run_async_001',
                actId: 'apify/instagram-scraper',
                status: currentApifyStatus,
                defaultDatasetId: 'ds_async_001',
                usageTotalUsd: currentApifyStatus === 'SUCCEEDED' ? 0.025 : 0,
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        if (u.includes('/datasets/')) {
          datasetCalls++;
          return new Response(JSON.stringify(mockItems), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response('Not Found', { status: 404 });
      };

      const baseNowMs = Date.parse('2026-12-11T17:35:00.000Z');
      const start1 = await HistoricalBackfillService.startBackfillBatch(source.id, {
        batchSize: 50,
        fetchFn: mockFetch as any,
        nowMs: baseNowMs,
      });

      assert.strictEqual(start1.success, true);
      assert.strictEqual(start1.status, 'STARTED');
      assert.strictEqual(start1.runId, 'run_async_001');
      assert.strictEqual(start1.reusedActiveRun, false);
      assert.strictEqual(startCalls, 1, 'Expected 1 Apify actor start call');
      assert.strictEqual(statusCalls, 0, 'startBackfillBatch must NOT block polling run status');
      assert.strictEqual(datasetCalls, 0, 'startBackfillBatch must NOT fetch dataset synchronously');

      // Second click while active must reuse run_async_001 with ZERO additional Apify start calls
      const start2 = await HistoricalBackfillService.startBackfillBatch(source.id, {
        batchSize: 50,
        fetchFn: mockFetch as any,
        nowMs: baseNowMs + 4000,
      });
      assert.strictEqual(start2.success, true);
      assert.strictEqual(start2.status, 'STARTED');
      assert.strictEqual(start2.runId, 'run_async_001');
      assert.strictEqual(start2.reusedActiveRun, true);
      assert.strictEqual(startCalls, 1, 'Duplicate start must NOT trigger a second Apify run');

      // First poll while Apify is still RUNNING
      const poll1 = await HistoricalBackfillService.pollBackfillRun(source.id, {
        runId: 'run_async_001',
        fetchFn: mockFetch as any,
        nowMs: baseNowMs + 6000,
      });
      assert.strictEqual(poll1.success, true);
      assert.strictEqual(poll1.status, 'RUNNING');
      assert.strictEqual(poll1.batchesProcessed, 0);
      assert.strictEqual(datasetCalls, 0);

      // Apify completes -> second poll ingests items and clears RUNNING
      currentApifyStatus = 'SUCCEEDED';
      const poll2 = await HistoricalBackfillService.pollBackfillRun(source.id, {
        runId: 'run_async_001',
        fetchFn: mockFetch as any,
        nowMs: baseNowMs + 12000,
      });
      assert.strictEqual(poll2.success, true);
      assert.strictEqual(poll2.status, 'COMPLETED');
      assert.strictEqual(poll2.discoveredCount, 2);
      assert.strictEqual(poll2.batchesProcessed, 1);
      assert.strictEqual(poll2.cursorStatus, 'IDLE');
      assert.strictEqual(poll2.oldestTimestampReached, '2026-10-01T08:00:00.000Z');
      assert.strictEqual(datasetCalls, 1);

      // Replay poll for same runId must be idempotent (no duplicate batch increment or dataset fetch)
      const poll3 = await HistoricalBackfillService.pollBackfillRun(source.id, {
        runId: 'run_async_001',
        fetchFn: mockFetch as any,
        nowMs: baseNowMs + 15000,
      });
      assert.strictEqual(poll3.success, true);
      assert.strictEqual(poll3.status, 'COMPLETED');
      assert.strictEqual(poll3.alreadyProcessed, true);
      assert.strictEqual(poll3.batchesProcessed, 1, 'Batches processed must remain 1 on replay poll');
      assert.strictEqual(datasetCalls, 1, 'Dataset must not be re-fetched after completion');
      console.log('  ✓ Passed async start, duplicate-start reuse, RUNNING->COMPLETED transition & idempotent poll.');
    }

    // -------------------------------------------------------------------------
    // Test 2: Stale RUNNING cursor recovery (legacy untracked & >5m tracked)
    // -------------------------------------------------------------------------
    console.log('[Test 2] Recovering stale RUNNING states (untracked >60s & tracked >5m TTL)...');
    {
      const { raw } = setupFreshDb();
      const { source } = await seedSourceAndApify('t2');

      // Seed a stuck RUNNING cursor from 10 minutes ago with NO active event (simulating old 12s timeout)
      const staleIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      raw
        .prepare(
          `INSERT INTO historical_backfill_cursor (
            source_id, status, batch_size, total_discovered_count, total_archived_count,
            current_batch_count, max_cost_limit_usd, accumulated_cost_usd, created_at, updated_at
          ) VALUES (?, 'RUNNING', 100, 0, 0, 0, 5.0, 0.0, ?, ?)`
        )
        .run(source.id, staleIso, staleIso);

      const getRes = await backfillGet(
        makeAdminRequest(`https://autoshorts.example.com/api/sources/instagram/${source.id}/backfill`, 'GET'),
        { params: Promise.resolve({ id: source.id }) }
      );
      assert.strictEqual(getRes.status, 200);
      const getJson: any = await getRes.json();
      assert.strictEqual(getJson.success, true);
      assert.strictEqual(getJson.cursor.status, 'IDLE', 'Stale untracked RUNNING cursor must auto-recover to IDLE');
      assert.strictEqual(getJson.cursor.stale_recovered, true);

      // Now verify tracked run older than 5m TTL also recovers
      const expiredStartIso = new Date(Date.now() - 6 * 60 * 1000).toISOString();
      await Repository.saveHistoricalBackfillCursor({
        source_id: source.id,
        status: 'RUNNING',
        batch_size: 50,
        total_discovered_count: 0,
        total_archived_count: 0,
        current_batch_count: 0,
        max_cost_limit_usd: 5.0,
        accumulated_cost_usd: 0.0,
        last_run_at: expiredStartIso,
        created_at: expiredStartIso,
        updated_at: expiredStartIso,
      });
      await Repository.recordApifyWebhookEvent({
        id: 'evt_stale_ttl',
        event_id: 'backfill_run_stale_5m',
        event_type: 'HISTORICAL_BACKFILL_ACTIVE',
        run_id: 'run_stale_5m',
        payload_json: JSON.stringify({ sourceId: source.id, batchSize: 50, startedAt: expiredStartIso }),
        processing_status: 'PENDING',
        reels_discovered_count: 0,
        received_at: expiredStartIso,
      });

      const recoveredTracked = await HistoricalBackfillService.getCursorWithRecovery(source.id);
      assert.strictEqual(recoveredTracked.status, 'IDLE');
      assert.strictEqual(recoveredTracked.stale_recovered, true);
      console.log('  ✓ Passed automatic recovery for both untracked and >5m tracked RUNNING cursors.');
    }

    // -------------------------------------------------------------------------
    // Test 3: Consistent Discovered count between summary KPI and source dropdown
    // -------------------------------------------------------------------------
    console.log('[Test 3] Discovered count reconciles lag between instagram_sources and master_reels...');
    {
      const { raw } = setupFreshDb();
      const { account, source } = await seedSourceAndApify('t3');
      const nowIso = new Date().toISOString();

      // Simulate source column reading 2 while master_reels actually has 4 rows for that source (including 1 unlinked source_id=null)
      await Repository.updateInstagramSource(source.id, { total_reels_discovered: 2 });
      for (let i = 1; i <= 4; i++) {
        await Repository.addMasterReel({
          id: `reel_rec_${i}`,
          shortcode: `RecCode00${i}`,
          source_id: i === 4 ? null : source.id,
          source_username: source.username,
          canonical_url: `https://www.instagram.com/reel/RecCode00${i}/`,
          discovery_workflow: i >= 3 ? 'HISTORICAL_BACKFILL' : 'NEW_REEL_MONITOR',
          apify_account_id: account.id,
          acquisition_status: 'PENDING',
          publishing_status: 'PENDING',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
          views_count: 0,
          likes_count: 0,
          comments_count: 0,
          retry_count: 0,
          max_retries: 3,
          created_at: nowIso,
          updated_at: nowIso,
        });
      }

      const [summary, sources] = await Promise.all([
        OldVideosManagerService.getDashboardSummary(),
        InstagramSourceService.listSources(),
      ]);
      assert.strictEqual(summary.discoveredCount, 4);
      assert.strictEqual(sources[0].total_reels_discovered, 4, 'Dropdown count must match master_reels discovered count (even when source_id is null)');
      console.log('  ✓ Passed master_reels vs instagram_sources discovered count reconciliation (4 === 4).');
    }

    // -------------------------------------------------------------------------
    // Test 4: HTTP Route auth guards & poll endpoint failure propagation
    // -------------------------------------------------------------------------
    console.log('[Test 4] HTTP route auth guards and backfill/poll error surfacing...');
    {
      setupFreshDb();
      const { source } = await seedSourceAndApify('t4');

      const unauthStart = await backfillPost(
        new NextRequest(`https://autoshorts.example.com/api/sources/instagram/${source.id}/backfill`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: source.id }) }
      );
      assert.strictEqual(unauthStart.status, 401);

      const unauthPoll = await backfillPollPost(
        new NextRequest(`https://autoshorts.example.com/api/sources/instagram/${source.id}/backfill/poll`, {
          method: 'POST',
        }),
        { params: Promise.resolve({ id: source.id }) }
      );
      assert.strictEqual(unauthPoll.status, 401);

      // Pause blocks start cleanly with 400 + real error message
      await HistoricalBackfillService.getOrCreateCursor(source.id);
      await HistoricalBackfillService.pauseBackfill(source.id);
      const pausedPost = await backfillPost(
        makeAdminRequest(`https://autoshorts.example.com/api/sources/instagram/${source.id}/backfill`, 'POST', {
          batchSize: 50,
        }),
        { params: Promise.resolve({ id: source.id }) }
      );
      assert.strictEqual(pausedPost.status, 400);
      const pausedJson: any = await pausedPost.json();
      assert.strictEqual(pausedJson.status, 'PAUSED');
      assert(String(pausedJson.error || '').includes('paused'));
      console.log('  ✓ Passed route auth guards (401) and PAUSED error surfacing (400).');
    }

    console.log('\n🎉 ALL PHASE 11L.11 ASYNC BACKFILL TESTS PASSED CLEANLY.');
  } finally {
    setD1Database(null);
    Repository.resetDemo();
  }
}

runTests().catch((err) => {
  console.error('Phase 11L.11 test failed:', err);
  process.exit(1);
});
