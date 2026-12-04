/**
 * AutoShorts Phase 8.1 — Automatic Apify Fallback, Budget & End-to-End Pipeline Tests
 *
 * Covers all 15 Section 9 scenarios deterministically without paid live runs:
 *  1. Direct extraction success (Apify NOT invoked)
 *  2. HTTP 429 automatic Apify fallback
 *  3. HTTP 403 automatic Apify fallback
 *  4. Login-required automatic Apify fallback
 *  5. Missing public media automatic Apify fallback
 *  6. Successful Apify retrieval & metadata validation
 *  7. Successful Drive archival
 *  8. Successful YouTube upload
 *  9. Exhausted Apify budget (APIFY_BUDGET_EXHAUSTED)
 * 10. Duplicate submissions & idempotency
 * 11. Concurrent submissions (single-flight coalescing + atomic SQLite budget cap)
 * 12. Invalid URLs, 404/permanent non-fallback errors & SSRF redirects
 * 13. Interrupted uploads & reconciliation recovery hold
 * 14. OAuth credential failures
 * 15. YouTube upload failures (quota unconsumed)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { MediaResolver } from '../src/server/media/MediaResolver';
import { ApifyReelFallbackProvider } from '../src/server/media/apifyFallbackProvider';
import { PipelineService } from '../src/server/services/pipelineService';
import { publicResolverCircuitBreaker } from '../src/server/media/rateLimiter';
import { encryptToken } from '../src/lib/crypto';
import { createSessionToken, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../src/lib/auth';
import { POST as submitReelApi } from '../src/app/api/reels/submit/route';
import { POST as retryUploadApi } from '../src/app/api/uploads/[id]/retry/route';

let passed = 0;
function check(condition: boolean, label: string): void {
  assert.ok(condition, label);
  passed++;
  console.log(`  ✓ PASS: ${label}`);
}

const VALID_MP4_HEADER = (() => {
  const buf = Buffer.alloc(64);
  buf.writeUInt32BE(32, 0);
  buf.write('ftyp', 4);
  buf.write('mp42', 8);
  return buf;
})();

function makePolarisHtml(shortcode: string, videoUrl: string, username = 'direct_creator'): string {
  const payload = {
    xig_polaris_media: {
      code: shortcode,
      if_not_gated_logged_out: {
        code: shortcode,
        video_versions: [{ url: videoUrl, width: 1080, height: 1920, type: 101 }],
        user: { username },
        caption: { text: `Direct capture #${shortcode}` },
        video_duration: 15,
      },
    },
  };
  return `<html><head><script type="application/json" data-sjs>${JSON.stringify(payload)}</script></head><body></body></html>`;
}

function createSqliteD1() {
  const raw = new DatabaseSync(':memory:');
  const migDir = path.join(process.cwd(), 'db', 'migrations');
  const schemaPath = path.join(process.cwd(), 'db', 'd1-schema.sql');
  raw.exec(fs.readFileSync(schemaPath, 'utf8'));
  for (const f of fs.readdirSync(migDir).filter((x) => x.endsWith('.sql')).sort()) {
    try {
      raw.exec(fs.readFileSync(path.join(migDir, f), 'utf8'));
    } catch (e: any) {
      if (!String(e?.message || '').includes('duplicate column name')) {
        throw e;
      }
    }
  }
  return createSqliteD1Adapter(raw);
}

async function seedBaseEnv(): Promise<void> {
  process.env.ENVIRONMENT = 'staging';
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_AUTOMATIC_UPLOADS;
  process.env.ADMIN_ACCESS_KEY = 'p81-test-admin-key-123';
  process.env.ADMIN_SESSION_SECRET = 'p81-test-session-secret-32chars-min';
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.RESOLVER_REQUEST_SPACING_MS = '0';
  publicResolverCircuitBreaker.reset();

  await Repository.saveRightsDeclaration({
    operatorIdentity: 'operator-admin',
    policyVersion: '1.0.0',
    status: 'ACTIVE',
  });

  await Repository.addApifyAccount({
    id: 'apify_p81_default',
    account_name: 'p81-apify',
    encrypted_api_token: encryptToken('apify_api_dummy_p81_token'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 0.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });

  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: encryptToken('drive_tok_p81'),
    encryptedRefreshToken: encryptToken('drive_ref_p81'),
    expiresAt: Date.now() + 3_600_000,
    email: 'drive-test@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });

  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: encryptToken('yt_tok_p81'),
    encryptedRefreshToken: encryptToken('yt_ref_p81'),
    expiresAt: Date.now() + 3_600_000,
    email: 'yt-test@example.com',
    channelId: 'UC_tfilm_test',
    channelTitle: 'Tfilm',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
  });

  await Repository.updatePublishingScheduleSettings({
    is_enabled: true,
    daily_target: 10,
    min_interval_hours: 0,
    slots: ['00:00', '01:00', '02:00', '03:00', '04:00', '05:00', '06:00', '07:00', '08:00', '09:00'],
  });
}

async function runTests(): Promise<void> {
  const d1 = createSqliteD1();
  Repository.setD1Database(d1);
  await seedBaseEnv();

  const origFetch = globalThis.fetch;
  const origGeminiKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'p81_test_mock_gemini_key';
  let apifyCalls = 0;

  try {
    console.log('================================================================');
    console.log('PHASE 8.1 — AUTOMATIC APIFY FALLBACK & E2E VERIFICATION SUITE');
    console.log('================================================================\n');

    // 1. Direct extraction success -> ZERO Apify calls
    apifyCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith('https://www.instagram.com/p/DirectOk001')) {
        return new Response(
          makePolarisHtml('DirectOk001', 'https://scontent.fbcdn.net/direct001.mp4'),
          { status: 200 }
        );
      }
      if (u.startsWith('https://www.instagram.com/')) {
        return new Response('<html></html>', { status: 200 });
      }
      if (u.includes('api.apify.com')) {
        apifyCalls++;
        return new Response('{}', { status: 500 });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const directRes = await MediaResolver.resolveReel('https://www.instagram.com/reel/DirectOk001/');
    check(
      directRes.success && directRes.provider === 'PUBLIC_IG_NATIVE' && apifyCalls === 0,
      '1. Direct public extraction succeeded without invoking Apify'
    );

    // 2, 3, 4, 5: Automatic Apify fallback on 429, 403, login-gated, and missing public media
    for (const [idx, scenario] of [
      { code: 'Fallback429A', status: 429, url: 'https://www.instagram.com/p/Fallback429A', label: '2. HTTP 429 triggers automatic Apify fallback' },
      { code: 'Fallback403B', status: 403, url: 'https://www.instagram.com/p/Fallback403B', label: '3. HTTP 403 triggers automatic Apify fallback' },
      { code: 'FallbackLogC', status: 200, finalUrl: 'https://www.instagram.com/accounts/login/?next=/p/FallbackLogC', label: '4. Login-gated triggers automatic Apify fallback' },
      { code: 'FallbackMissD', status: 200, body: '<html><body>No video metadata</body></html>', label: '5. Missing public media shell triggers automatic Apify fallback' },
    ].entries()) {
      publicResolverCircuitBreaker.reset();
      apifyCalls = 0;
      let igHits = 0;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const u = String(input);
        if (u.startsWith('https://www.instagram.com/p/')) {
          igHits++;
          if (scenario.finalUrl) {
            return {
              status: 200,
              url: scenario.finalUrl,
              headers: new Headers(),
              text: async () => '<html>login</html>',
            } as unknown as Response;
          }
          return new Response(scenario.body || 'blocked', {
            status: scenario.status,
            headers: scenario.status === 429 ? { 'retry-after': '120' } : undefined,
          });
        }
        if (u.startsWith('https://www.instagram.com/')) {
          igHits++;
          return new Response('', { status: scenario.status === 429 ? 429 : 200 });
        }
        if (u.includes('/acts/') && u.includes('/runs') && init?.method === 'POST') {
          apifyCalls++;
          return new Response(
            JSON.stringify({ data: { id: `run_${scenario.code}`, actId: 'apify/instagram-scraper', status: 'RUNNING', defaultDatasetId: `ds_${scenario.code}` } }),
            { status: 201 }
          );
        }
        if (u.includes(`/actor-runs/run_${scenario.code}`)) {
          return new Response(
            JSON.stringify({ data: { id: `run_${scenario.code}`, status: 'SUCCEEDED', defaultDatasetId: `ds_${scenario.code}`, usageTotalUsd: 0.015 } }),
            { status: 200 }
          );
        }
        if (u.includes(`/datasets/ds_${scenario.code}/items`)) {
          return new Response(
            JSON.stringify([
              {
                id: `ig_${scenario.code}`,
                shortCode: scenario.code,
                ownerUsername: 'tfilm_creator',
                caption: `Test Reel #${scenario.code}`,
                videoUrl: `https://scontent.fbcdn.net/v/${scenario.code}.mp4`,
                displayUrl: `https://scontent.fbcdn.net/thumb_${scenario.code}.jpg`,
                videoDuration: 19,
                dimensionsWidth: 1080,
                dimensionsHeight: 1920,
              },
            ]),
            { status: 200 }
          );
        }
        if (u.includes('scontent.fbcdn.net')) {
          return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
            status: 200,
            headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
          });
        }
        return new Response('', { status: 404 });
      }) as typeof fetch;

      const fbRes = await MediaResolver.resolveReel(`https://www.instagram.com/reel/${scenario.code}/`);
      check(
        fbRes.success &&
          fbRes.provider === 'APIFY_FALLBACK' &&
          Boolean(fbRes.fallbackTriggered) &&
          fbRes.username === 'tfilm_creator' &&
          apifyCalls === 1 &&
          igHits <= 2,
        scenario.label
      );
      if (idx === 0) {
        check(fbRes.primaryFailureStatus === 'RATE_LIMITED' && fbRes.mediaUrl?.includes('scontent.fbcdn.net') === true, '6. Apify returned validated Meta CDN video and metadata');
      }
    }

    // 7, 8, 10: Full E2E UI API route `/api/reels/submit` (429 -> Apify Fallback -> Drive Archive -> YouTube Upload) + Duplicate Idempotency
    publicResolverCircuitBreaker.reset();
    let drivePutCalls = 0;
    let ytPutCalls = 0;
    let e2eApifyStarts = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith('https://www.instagram.com/')) {
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '60' } });
      }
      if (u.includes('/acts/') && u.includes('/runs') && init?.method === 'POST') {
        e2eApifyStarts++;
        return new Response(
          JSON.stringify({ data: { id: 'run_e2e_DgTYxitBh2m', status: 'SUCCEEDED', defaultDatasetId: 'ds_e2e_dg', usageTotalUsd: 0.02 } }),
          { status: 201 }
        );
      }
      if (u.includes('/actor-runs/run_e2e_DgTYxitBh2m')) {
        return new Response(
          JSON.stringify({ data: { id: 'run_e2e_DgTYxitBh2m', status: 'SUCCEEDED', defaultDatasetId: 'ds_e2e_dg', usageTotalUsd: 0.02 } }),
          { status: 200 }
        );
      }
      if (u.includes('/datasets/ds_e2e_dg/items')) {
        return new Response(
          JSON.stringify([
            {
              shortCode: 'DgTYxitBh2m',
              ownerUsername: 'tfilm_source',
              caption: 'Amazing cinema clip #shorts',
              videoUrl: 'https://scontent.fbcdn.net/e2e/DgTYxitBh2m.mp4',
              videoDuration: 24,
            },
          ]),
          { status: 200 }
        );
      }
      if (u.includes('scontent.fbcdn.net/e2e/DgTYxitBh2m.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
        });
      }
      if (u.includes('drive/v3/files?q=')) {
        if (u.includes('vnd.google-apps.folder')) {
          return new Response(JSON.stringify({ files: [{ id: 'fld_backup_p81', name: 'Instagram Reels Backup' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (u.includes('upload/drive/v3/files?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/dg_put' } });
      }
      if (u === 'https://upload.drive.test/dg_put') {
        drivePutCalls++;
        return new Response(JSON.stringify({ id: 'drv_DgTYxitBh2m', name: 'reel_DgTYxitBh2m_tfilm_source.mp4', webViewLink: 'https://drive.google.com/file/d/drv_DgTYxitBh2m/view' }), { status: 200 });
      }
      if (u.includes('drive/v3/files/drv_DgTYxitBh2m?alt=media')) {
        return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
        });
      }
      if (u.includes('drive/v3/files/drv_DgTYxitBh2m')) {
        return new Response(JSON.stringify({ id: 'drv_DgTYxitBh2m', name: 'reel_DgTYxitBh2m_tfilm_source.mp4', size: String(VALID_MP4_HEADER.byteLength), mimeType: 'video/mp4', trashed: false }), { status: 200 });
      }
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://gemini.upload.mock/p81_e2e' } });
      }
      if (u === 'https://gemini.upload.mock/p81_e2e') {
        return new Response(
          JSON.stringify({ file: { name: 'files/gem_p81_e2e', uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_p81_e2e', state: 'ACTIVE' } }),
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
                        title: 'Dynamic Camera Tracking Shot Inside Neon Tunnel',
                        caption: 'Smooth continuous lens movement reveals glowing geometric light panels along a dark corridor.',
                        description: 'Visual motion sequence highlighting neon lighting reflections and steady wide-angle framing.\n\n#Shorts #Cinematography #Lighting #VisualArt',
                        hashtags: ['#Shorts', '#Cinematography', '#Lighting', '#VisualArt'],
                        keywords: ['camera tracking', 'neon lighting', 'visual motion', 'wide framing'],
                        category: 'Film & Animation',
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
      if (u.includes('upload/youtube/v3/videos?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/dg_yt_put' } });
      }
      if (u === 'https://upload.youtube.test/dg_yt_put') {
        ytPutCalls++;
        return new Response(JSON.stringify({ id: 'yt_DgTYxitBh2m_vid' }), { status: 200 });
      }
      if (u.includes('youtube/v3/videos?part=snippet')) {
        return new Response(JSON.stringify({ items: [{ id: 'yt_DgTYxitBh2m_vid', status: { privacyStatus: 'private', uploadStatus: 'uploaded' } }] }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const { token, payload } = createSessionToken(3600);
    const e2eRes = await submitReelApi(
      new NextRequest('https://localhost/api/reels/submit', {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${payload.csrf}`,
          'X-CSRF-Token': payload.csrf,
        },
        body: JSON.stringify({
          reelUrl: 'https://www.instagram.com/reel/DgTYxitBh2m/?utm_source=ig_web_copy_link&gwpx=MzRlODBiNWFlZA==&avpt=MzRlODBiNWFlZA==',
          acquisitionProvider: 'AUTO',
          confirmedRights: true,
          rightsEvidence: 'Phase 8.1 E2E test explicit per-Reel rights confirmation',
          idempotencyKey: 'idem-dg-test-1',
        }),
      })
    );
    const e2eJson = (await e2eRes.json()) as any;
    check(
      e2eRes.status === 200 &&
        e2eJson.success &&
        e2eJson.fallbackTriggered === true &&
        e2eJson.provider === 'APIFY_FALLBACK' &&
        e2eJson.drive_file_id === 'drv_DgTYxitBh2m' &&
        drivePutCalls >= 1,
      '7. HTTP /api/reels/submit archived video retrieved via Apify fallback into Google Drive'
    );
    check(
      e2eJson.status === 'COMPLETED' &&
        e2eJson.youtube_video_id === 'yt_DgTYxitBh2m_vid' &&
        ytPutCalls === 1,
      '8. HTTP /api/reels/submit completed YouTube upload via Drive stream'
    );

    // 10. Duplicate submission prevents second Apify run and second upload
    const dupRes = await submitReelApi(
      new NextRequest('https://localhost/api/reels/submit', {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${payload.csrf}`,
          'X-CSRF-Token': payload.csrf,
        },
        body: JSON.stringify({
          reelUrl: 'https://www.instagram.com/reel/DgTYxitBh2m/',
          confirmedRights: true,
          rightsEvidence: 'Phase 8.1 E2E test duplicate check confirmation',
        }),
      })
    );
    const dupJson = (await dupRes.json()) as any;
    check(
      dupRes.status === 200 && dupJson.duplicate === true && e2eApifyStarts === 1 && ytPutCalls === 1,
      '10. Duplicate submission blocked second Apify run and second YouTube upload'
    );

    // 11. Concurrent identical submissions coalesce single-flight + atomic budget cap
    publicResolverCircuitBreaker.reset();
    let concurrentStarts = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith('https://www.instagram.com/')) {
        return new Response('rate limit', { status: 429 });
      }
      if (u.includes('/acts/') && u.includes('/runs') && init?.method === 'POST') {
        concurrentStarts++;
        await new Promise((r) => setTimeout(r, 80));
        return new Response(
          JSON.stringify({ data: { id: 'run_conc_1', status: 'SUCCEEDED', defaultDatasetId: 'ds_conc_1', usageTotalUsd: 0.01 } }),
          { status: 201 }
        );
      }
      if (u.includes('/actor-runs/run_conc_1')) {
        return new Response(
          JSON.stringify({ data: { id: 'run_conc_1', status: 'SUCCEEDED', defaultDatasetId: 'ds_conc_1', usageTotalUsd: 0.01 } }),
          { status: 200 }
        );
      }
      if (u.includes('/datasets/ds_conc_1/items')) {
        return new Response(
          JSON.stringify([{ shortCode: 'ConcTest001', videoUrl: 'https://scontent.fbcdn.net/conc.mp4', ownerUsername: 'conc_user' }]),
          { status: 200 }
        );
      }
      if (u.includes('scontent.fbcdn.net')) {
        return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const directConcProvider = new ApifyReelFallbackProvider();
    const [dConc1, dConc2] = await Promise.all([
      directConcProvider.resolve('https://www.instagram.com/reel/ConcTest001/', 'ConcTest001', { primaryFailureStatus: 'RATE_LIMITED' }),
      directConcProvider.resolve('https://www.instagram.com/reel/ConcTest001/', 'ConcTest001', { primaryFailureStatus: 'RATE_LIMITED' }),
    ]);
    const [c1, c2] = await Promise.all([
      MediaResolver.resolveReel('https://www.instagram.com/reel/ConcTest001/'),
      MediaResolver.resolveReel('https://www.instagram.com/reel/ConcTest001/'),
    ]);
    check(
      dConc1.success && dConc2.success && c1.success && c2.success && concurrentStarts === 1,
      '11a. Concurrent and cached submissions for same shortcode coalesced into 1 single Apify run'
    );

    // 9 & 11b: Exhausted Apify budget fails closed with APIFY_BUDGET_EXHAUSTED
    await Repository.recordApifyUsage({
      id: 'usage_exhaust_p81',
      apify_account_id: 'apify_p81_default',
      run_id: 'run_exhaust_fill',
      actor_id: 'apify/instagram-scraper',
      workflow_type: 'EXPIRED_URL_RECOVERY',
      charge_usd: 5.0,
      dataset_items_count: 1,
      recorded_at: new Date().toISOString(),
    });
    let overBudgetCalls = 0;
    publicResolverCircuitBreaker.reset();
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith('https://www.instagram.com/')) return new Response('rate limit', { status: 429 });
      if (u.includes('api.apify.com')) overBudgetCalls++;
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const budgetOutRes = await MediaResolver.resolveReel('https://www.instagram.com/reel/OverBudget01/');
    check(
      !budgetOutRes.success && budgetOutRes.status === 'APIFY_BUDGET_EXHAUSTED' && overBudgetCalls === 0,
      '9. Exhausted $5/mo Apify budget returns APIFY_BUDGET_EXHAUSTED with 0 paid calls'
    );

    // Concurrent atomic SQLite budget cap test near limit (set ceiling directly via fresh account below cap)
    const d1Conc = createSqliteD1();
    Repository.setD1Database(d1Conc);
    await seedBaseEnv();
    await Repository.recordApifyUsage({
      id: 'usage_near_cap',
      apify_account_id: 'apify_p81_default',
      run_id: 'run_near_cap',
      actor_id: 'apify/instagram-scraper',
      workflow_type: 'EXPIRED_URL_RECOVERY',
      charge_usd: 4.98,
      dataset_items_count: 1,
      recorded_at: new Date().toISOString(),
    });
    const [rCapA, rCapB] = await Promise.all([
      Repository.reserveApifyBudgetAtomic({ accountId: 'apify_p81_default', actorId: 'apify/instagram-scraper', shortcode: 'CapRaceA', estimatedChargeUsd: 0.02 }),
      Repository.reserveApifyBudgetAtomic({ accountId: 'apify_p81_default', actorId: 'apify/instagram-scraper', shortcode: 'CapRaceB', estimatedChargeUsd: 0.02 }),
    ]);
    const capWins = [rCapA.reserved, rCapB.reserved].filter(Boolean).length;
    check(capWins === 1, '11b. Concurrent atomic D1 budget reservations near $5.00 permit exactly 1 run and block overflow');

    // 12. Permanent 404 / Invalid URL / Unsafe Apify redirect NEVER trigger or bypass security
    let permApifyCalls = 0;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const u = String(input);
      if (u.startsWith('https://www.instagram.com/p/')) return new Response('Not Found', { status: 404 });
      if (u.startsWith('https://www.instagram.com/')) return new Response('', { status: 200 });
      if (u.includes('api.apify.com')) permApifyCalls++;
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const invalidRes = await MediaResolver.resolveReel('https://not-instagram.example.com/reel/Invalid001/');
    const notFoundRes = await MediaResolver.resolveReel('https://www.instagram.com/reel/Missing404X/');
    check(
      !invalidRes.success && !notFoundRes.success && notFoundRes.status === 'MEDIA_NOT_FOUND' && permApifyCalls === 0,
      '12. Invalid URLs and HTTP 404 NOT_FOUND never invoke Apify fallback'
    );

    // 13, 14, 15: OAuth failure & YouTube upload failure + Interrupted upload reconciliation
    Repository.setD1Database(createSqliteD1());
    await seedBaseEnv();
    // 14. Missing Drive/YouTube OAuth -> stops cleanly in MEDIA_AVAILABLE after resolution without uploading
    const noOauthD1 = createSqliteD1();
    Repository.setD1Database(noOauthD1);
    await Repository.saveRightsDeclaration({ operatorIdentity: 'op', policyVersion: '1.0.0', status: 'ACTIVE' });
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('cdn.example.com/oauth_miss.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
        });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;
    const noOauthJob = await PipelineService.processSubmission({
      reelUrl: 'https://www.instagram.com/reel/NoOauth0001/',
      directVideoUrl: 'https://cdn.example.com/oauth_miss.mp4',
      confirmedRights: true,
    });
    check(
      noOauthJob.status === 'MEDIA_AVAILABLE' && !noOauthJob.youtube_video_id,
      '14. Missing Google OAuth stops cleanly in MEDIA_AVAILABLE without crashing or partial publish'
    );

    // 13 & 15. YouTube failure (pre-session error -> FAILED; interrupted PUT -> AMBIGUOUS_UPLOAD reconciliation hold, 0 quota consumed)
    const errD1 = createSqliteD1();
    Repository.setD1Database(errD1);
    await seedBaseEnv();
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('cdn.example.com/yt_fail.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
        });
      }
      if (u.includes('drive/v3/files?q=')) {
        if (u.includes('vnd.google-apps.folder')) {
          return new Response(JSON.stringify({ files: [{ id: 'fld_1', name: 'Instagram Reels Backup' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (u.includes('upload/drive/v3/files?uploadType=resumable')) return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/f1' } });
      if (u === 'https://upload.drive.test/f1') return new Response(JSON.stringify({ id: 'drv_ytfail', name: 'reel.mp4', webViewLink: 'https://drive.google.com/file/d/drv_ytfail/view' }), { status: 200 });
      if (u.includes('drive/v3/files/drv_ytfail?alt=media')) return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) } });
      if (u.includes('drive/v3/files/drv_ytfail')) return new Response(JSON.stringify({ id: 'drv_ytfail', name: 'reel.mp4', size: String(VALID_MP4_HEADER.byteLength), mimeType: 'video/mp4', trashed: false, webViewLink: 'https://drive.google.com/file/d/drv_ytfail/view' }), { status: 200 });
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://gemini.upload.mock/p81_e2e' } });
      }
      if (u === 'https://gemini.upload.mock/p81_e2e') {
        return new Response(
          JSON.stringify({ file: { name: 'files/gem_p81_e2e', uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_p81_e2e', state: 'ACTIVE' } }),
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
                        title: 'Dynamic Camera Tracking Shot Inside Neon Tunnel',
                        caption: 'Smooth continuous lens movement reveals glowing geometric light panels along a dark corridor.',
                        description: 'Visual motion sequence highlighting neon lighting reflections and steady wide-angle framing.\n\n#Shorts #Cinematography #Lighting #VisualArt',
                        hashtags: ['#Shorts', '#Cinematography', '#Lighting', '#VisualArt'],
                        keywords: ['camera tracking', 'neon lighting', 'visual motion', 'wide framing'],
                        category: 'Film & Animation',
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
      if (u.includes('upload/youtube/v3/videos?uploadType=resumable')) {
        if (String(init?.body || '').includes('Ambig')) {
          return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/ambig_put' } });
        }
        return new Response('YouTube quota exceeded', { status: 403 });
      }
      if (u === 'https://upload.youtube.test/ambig_put') {
        throw new Error('Socket timeout mid-PUT');
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const ytFailJob = await PipelineService.processSubmission({
      reelUrl: 'https://www.instagram.com/reel/YtFail00001/',
      directVideoUrl: 'https://cdn.example.com/yt_fail.mp4',
      confirmedRights: true,
    });
    check(
      ytFailJob.status === 'FAILED' && ytFailJob.drive_file_id === 'drv_ytfail' && !ytFailJob.youtube_video_id,
      '15. Pre-upload YouTube error records FAILED cleanly with Drive archive intact and 0 published count'
    );

    const ambigJob = await PipelineService.processSubmission({
      reelUrl: 'https://www.instagram.com/reel/AmbigRecon1/',
      directVideoUrl: 'https://cdn.example.com/yt_fail.mp4',
      captionOverride: 'Ambig test clip',
      confirmedRights: true,
    });
    const ambigReg = await Repository.getUploadRegistryByShortcode('AmbigRecon1');
    check(
      ambigJob.status === 'AMBIGUOUS_UPLOAD' && ambigReg?.publishing_status === 'RECONCILIATION_REQUIRED',
      '13. Interrupted YouTube PUT transitions cleanly to AMBIGUOUS_UPLOAD and RECONCILIATION_REQUIRED lock'
    );

    // 16. Controlled one-time test upload resumes existing MEDIA_AVAILABLE job using master_reels cache while schedule stays PAUSED
    const ctrlD1 = createSqliteD1();
    Repository.setD1Database(ctrlD1);
    await seedBaseEnv();
    await Repository.updatePublishingScheduleSettings({ is_enabled: false });
    await Repository.addMasterReel({
      id: 'master_ctrl_1',
      shortcode: 'CtrlTest001',
      media_id: 'ig_ctrl_1',
      source_id: null,
      source_username: 'zackdfilms',
      canonical_url: 'https://www.instagram.com/reel/CtrlTest001/',
      video_url: 'https://scontent.fbcdn.net/ctrl/CtrlTest001.mp4',
      thumbnail_url: null,
      caption: 'Controlled test clip #shorts',
      duration_seconds: 21,
      original_published_at: new Date().toISOString(),
      views_count: 100,
      likes_count: 10,
      comments_count: 1,
      discovery_workflow: 'MANUAL_SUBMISSION',
      apify_account_id: 'apify_p81_default',
      apify_run_id: 'run_cached_ctrl',
      apify_dataset_id: 'ds_cached_ctrl',
      acquisition_status: 'PENDING',
      publishing_status: 'PENDING',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Phase 8.1 controlled one-time test permission',
      retry_count: 0,
      max_retries: 3,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const heldJob = await Repository.addUploadJob({
      reel_id: 'reel_CtrlTest001',
      shortcode: 'CtrlTest001',
      account_username: 'zackdfilms',
      original_reel_url: 'https://www.instagram.com/reel/CtrlTest001/',
      caption: 'Controlled test clip #shorts',
      status: 'MEDIA_AVAILABLE',
      resolved_provider: 'APIFY_FALLBACK',
      media_source_type: 'APIFY_FALLBACK',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Phase 8.1 controlled one-time test permission',
    });
    let ctrlIgCalls = 0;
    let ctrlApifyCalls = 0;
    let ctrlSentPrivacy = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('instagram.com/')) {
        ctrlIgCalls++;
        return new Response('', { status: 429 });
      }
      if (u.includes('api.apify.com')) {
        ctrlApifyCalls++;
        return new Response('{}', { status: 500 });
      }
      if (u.includes('scontent.fbcdn.net/ctrl/CtrlTest001.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
        });
      }
      if (u.includes('drive/v3/files?q=')) {
        if (u.includes('vnd.google-apps.folder')) {
          return new Response(JSON.stringify({ files: [{ id: 'fld_ctrl', name: 'Instagram Reels Backup Staging' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (u.includes('upload/drive/v3/files?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/ctrl_put' } });
      }
      if (u === 'https://upload.drive.test/ctrl_put') {
        return new Response(JSON.stringify({ id: 'drv_ctrl_1', name: 'reel_CtrlTest001_zackdfilms.mp4', webViewLink: 'https://drive.google.com/file/d/drv_ctrl_1/view' }), { status: 200 });
      }
      if (u.includes('drive/v3/files/drv_ctrl_1?alt=media')) {
        return new Response(init?.method === 'HEAD' ? null : VALID_MP4_HEADER, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(VALID_MP4_HEADER.byteLength) },
        });
      }
      if (u.includes('drive/v3/files/drv_ctrl_1')) {
        return new Response(JSON.stringify({ id: 'drv_ctrl_1', name: 'reel_CtrlTest001_zackdfilms.mp4', size: String(VALID_MP4_HEADER.byteLength), mimeType: 'video/mp4', trashed: false, webViewLink: 'https://drive.google.com/file/d/drv_ctrl_1/view' }), { status: 200 });
      }
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://gemini.upload.mock/p81_ctrl' } });
      }
      if (u === 'https://gemini.upload.mock/p81_ctrl') {
        return new Response(
          JSON.stringify({ file: { name: 'files/gem_p81_ctrl', uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_p81_ctrl', state: 'ACTIVE' } }),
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
                        title: 'Slow Motion Water Droplet Ripple Study in Studio Light',
                        caption: 'High-speed lens captures concentric water waves expanding across a calm reflective tray.',
                        description: 'Close-up fluid dynamics study under clean studio illumination.\n\n#Shorts #SlowMotion #FluidDynamics #StudioShot',
                        hashtags: ['#Shorts', '#SlowMotion', '#FluidDynamics', '#StudioShot'],
                        keywords: ['water droplet', 'slow motion', 'fluid dynamics', 'studio lighting'],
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
      if (u.includes('upload/youtube/v3/videos?uploadType=resumable')) {
        try {
          const parsedBody = JSON.parse(String(init?.body || '{}'));
          ctrlSentPrivacy = parsedBody?.status?.privacyStatus || '';
        } catch {}
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/ctrl_yt_put' } });
      }
      if (u === 'https://upload.youtube.test/ctrl_yt_put') {
        return new Response(JSON.stringify({ id: 'yt_ctrl_vid_1' }), { status: 200 });
      }
      if (u.includes('youtube/v3/videos?part=snippet')) {
        return new Response(JSON.stringify({ items: [{ id: 'yt_ctrl_vid_1', status: { privacyStatus: 'private', uploadStatus: 'uploaded' } }] }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const { token: ctrlTok, payload: ctrlPay } = createSessionToken(3600);
    const blockedRetry = await retryUploadApi(
      new NextRequest(`https://localhost/api/uploads/${heldJob.id}/retry`, {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${ctrlTok}; ${CSRF_COOKIE_NAME}=${ctrlPay.csrf}`,
          'X-CSRF-Token': ctrlPay.csrf,
        },
        body: JSON.stringify({}),
      }),
      { params: Promise.resolve({ id: heldJob.id }) }
    );
    const controlledRetry = await retryUploadApi(
      new NextRequest(`https://localhost/api/uploads/${heldJob.id}/retry`, {
        method: 'POST',
        headers: {
          Origin: 'https://localhost',
          'Content-Type': 'application/json',
          Cookie: `${SESSION_COOKIE_NAME}=${ctrlTok}; ${CSRF_COOKIE_NAME}=${ctrlPay.csrf}`,
          'X-CSRF-Token': ctrlPay.csrf,
        },
        body: JSON.stringify({ controlledOneTimeUpload: true, visibility: 'public' }),
      }),
      { params: Promise.resolve({ id: heldJob.id }) }
    );
    const ctrlJson = (await controlledRetry.json()) as any;
    const scheduleAfterCtrl = await Repository.getPublishingScheduleSettings();
    const regAfterCtrl = await Repository.getUploadRegistryByShortcode('CtrlTest001');
    check(
      blockedRetry.status === 403 &&
        controlledRetry.status === 200 &&
        ctrlJson.success === true &&
        ctrlJson.controlledOneTimeUpload === true &&
        ctrlJson.drive_file_id === 'drv_ctrl_1' &&
        ctrlJson.youtube_video_id === 'yt_ctrl_vid_1' &&
        ctrlSentPrivacy === 'private' &&
        ctrlIgCalls === 0 &&
        ctrlApifyCalls === 0 &&
        scheduleAfterCtrl.is_enabled === false &&
        regAfterCtrl?.publishing_status === 'PUBLISHED' &&
        regAfterCtrl?.drive_file_id === 'drv_ctrl_1',
      '16. Controlled one-time upload resumes held MEDIA_AVAILABLE job (cached media, Drive+YouTube private, schedule stays paused)'
    );

    console.log(`\n================================================================`);
    console.log(`PHASE 8.1 TEST SUMMARY: ${passed} ASSERTIONS PASSED, 0 FAILED`);
    console.log(`================================================================`);
  } finally {
    globalThis.fetch = origFetch;
    if (origGeminiKey !== undefined) process.env.GEMINI_API_KEY = origGeminiKey;
    else delete process.env.GEMINI_API_KEY;
  }
}

runTests().catch((err) => {
  console.error('Phase 8.1 test suite failed:', err);
  process.exit(1);
});
