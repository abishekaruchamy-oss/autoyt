/**
 * tests/phase11g-reliability-audit.test.ts
 *
 * AUTOSHORTS PHASE 11G — COMPREHENSIVE RELIABILITY & FAILURE-RECOVERY AUDIT SUITE
 *
 * Strictly offline (mocked fetch + in-memory SQLite D1). Zero live Instagram/Apify/YouTube calls,
 * zero real Apify spend, zero real YouTube uploads, zero Production writes, zero local SSD media files.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { PipelineService } from '../src/server/services/pipelineService';
import { ApifyMediaStreamingService } from '../src/server/services/apifyMediaStreamingService';
import { GlobalDuplicatePreventionService } from '../src/server/services/globalDuplicatePreventionService';
import { GlobalPublishingGateService } from '../src/server/services/globalPublishingGateService';
import { AiMetadataCoordinator } from '../src/server/services/aiMetadataCoordinator';
import { evaluatePerReelRights } from '../src/server/services/rightsPolicyService';
import { MediaResolver, StandardPublicProbeProvider } from '../src/server/media/MediaResolver';
import { CloudNativePublicReelProvider } from '../src/server/media/cloudNativeResolver';
import { recordPublicCircuitSuccessD1 } from '../src/server/media/rateLimiter';
import { inspectMp4TracksFromUrl, MAX_RAM_MUX_BYTES } from '../src/server/media/mp4Inspector';
import { readBoundedText, MAX_PERMITTED_HTML_BYTES, redactMediaUrl } from '../src/server/media/streamValidation';
import { formatHumanReadableJobError, formatAcquisitionStatusLabel } from '../src/lib/utils';
import { UnifiedIngestionService } from '../src/server/ingestion/unifiedIngestion';
import { encryptToken } from '../src/lib/crypto';
import { POST as regenerateMetadataPost } from '../src/app/api/uploads/[id]/metadata/regenerate/route';

let passed = 0;
let failed = 0;
function check(cond: unknown, msg: string) {
  if (cond) {
    console.log(`  ✓ PASS: ${msg}`);
    passed++;
  } else {
    console.error(`  ✗ FAIL: ${msg}`);
    failed++;
    assert(Boolean(cond), msg);
  }
}

function buildValidProgressiveMp4Stub(opts?: { width?: number; height?: number; durationSec?: number; includeAudio?: boolean }): Uint8Array {
  const width = opts?.width ?? 720;
  const height = opts?.height ?? 1280;
  const durationSec = opts?.durationSec ?? 25;
  const includeAudio = opts?.includeAudio ?? true;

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
  const mvhdP = new Uint8Array(20);
  new DataView(mvhdP.buffer).setUint32(12, 1000, false);
  new DataView(mvhdP.buffer).setUint32(16, durationSec * 1000, false);
  const mdhdP = new Uint8Array(20);
  new DataView(mdhdP.buffer).setUint32(12, 1000, false);
  new DataView(mdhdP.buffer).setUint32(16, durationSec * 1000, false);

  const stsdVideo = buildBox('stbl', buildBox('stsd', concat(new Uint8Array(8), buildBox('avc1', new Uint8Array(16)))));
  const videoTrack = buildBox(
    'trak',
    concat(mkTkhd(1, width, height), buildBox('mdia', concat(buildBox('mdhd', mdhdP), mkHandler('vide'), buildBox('minf', stsdVideo))))
  );

  const tracks = [videoTrack];
  if (includeAudio) {
    const aPayload = new Uint8Array(28);
    const dv = new DataView(aPayload.buffer);
    dv.setUint16(16, 2, false);
    dv.setUint32(24, 48000 << 16, false);
    const stsdAudio = buildBox('stbl', buildBox('stsd', concat(new Uint8Array(8), buildBox('mp4a', aPayload))));
    tracks.push(
      buildBox(
        'trak',
        concat(mkTkhd(2, 0, 0), buildBox('mdia', concat(buildBox('mdhd', mdhdP), mkHandler('soun'), buildBox('minf', stsdAudio))))
      )
    );
  }

  const moov = buildBox('moov', concat(buildBox('mvhd', mvhdP), ...tracks));
  const ftyp = buildBox('ftyp', new Uint8Array([0x6d, 0x70, 0x34, 0x32, 0, 0, 0, 0]));
  const mdat = buildBox('mdat', new Uint8Array(128));
  return concat(ftyp, moov, mdat);
}

function makeFreshDb() {
  const rawDb = new DatabaseSync(':memory:');
  const baseSchema = fs.readFileSync(path.resolve('db/d1-schema.sql'), 'utf-8');
  rawDb.exec(baseSchema);

  const migrationsDir = path.resolve('db/migrations');
  const migrationFiles = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith('.sql'))
    .sort();
  for (const file of migrationFiles) {
    const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf-8');
    try {
      rawDb.exec(sql);
    } catch (err: any) {
      if (!/duplicate column name|already exists/i.test(err?.message || '')) {
        throw err;
      }
    }
  }
  const d1 = createSqliteD1Adapter(rawDb as any);
  setD1Database(d1);
  Repository.resetDemo();
  return { rawDb, d1 };
}

async function seedGoogleAndApify(options?: { apifyUsageUsd?: number; manualPublishEnabled?: boolean }) {
  const enc = encryptToken('mock_google_tok_11g');
  const exp = Date.now() + 3600 * 1000;
  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: enc,
    encryptedRefreshToken: enc,
    expiresAt: exp,
    email: 'drive-test@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: enc,
    encryptedRefreshToken: enc,
    expiresAt: exp,
    email: 'yt-test@example.com',
    channelId: 'UCtest11G',
    channelTitle: 'TestChannel11G',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
  });
  const nowIso = new Date().toISOString();
  await Repository.addApifyAccount({
    id: 'apify_11g',
    account_name: 'apify-test-11g',
    user_id: 'usr_11g',
    username: 'apify_test_11g',
    encrypted_api_token: encryptToken('apify_mock_tok'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: options?.apifyUsageUsd ?? 0.0,
    is_active: true,
    is_default: true,
    connection_status: 'CONNECTED',
    created_at: nowIso,
    updated_at: nowIso,
  });
  await Repository.updateAutomationSettings({
    is_enabled: false,
    default_visibility: 'private',
  });
  await Repository.setManualPublishingAuthorization(options?.manualPublishEnabled ?? true, {
    reason: 'Phase 11G offline test fixture',
  });
  await Repository.updatePublishingScheduleSettings({
    is_enabled: false,
    daily_target: 5,
    timezone: 'Asia/Kolkata',
    slots_json: ['12:00', '18:30'],
  });
}

function makeStandardDriveGeminiFetch(validMp4: Uint8Array, counters: { driveUploads: number; geminiCalls: number; ytInserts: number }, hooks?: {
  onDriveInit?: () => Response | null;
  onGeminiGenerate?: () => Response | null;
  onYtRefresh?: () => Response | null;
  onYtInit?: () => Response | null;
  onYtPut?: () => Response | null;
  onYtVideosList?: () => Response | null;
}) {
  return (async (url: any, init?: RequestInit) => {
    const u = String(url);
    if (u.includes('oauth2.googleapis.com/token')) {
      const custom = hooks?.onYtRefresh?.();
      if (custom) return custom;
      return new Response(JSON.stringify({ access_token: 'mock_refreshed_tok', expires_in: 3600 }), { status: 200 });
    }
    if (u.includes('cdn.mock.test/') && u.endsWith('.mp4')) {
      return new Response(init?.method === 'HEAD' ? null : Buffer.from(validMp4), {
        status: init?.headers && (init.headers as any).Range ? 206 : 200,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(validMp4.byteLength),
          ...(init?.headers && (init.headers as any).Range
            ? { 'Content-Range': `bytes 0-${validMp4.byteLength - 1}/${validMp4.byteLength}` }
            : {}),
        },
      });
    }
    if (u.includes('drive/v3/files?q=')) {
      if (u.includes('vnd.google-apps.folder')) {
        return new Response(JSON.stringify({ files: [{ id: 'fld_11g', name: 'Instagram Reels Backup Staging' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }
    if (u.includes('upload/drive/v3/files?uploadType=resumable')) {
      const custom = hooks?.onDriveInit?.();
      if (custom) return custom;
      const seq = ++counters.driveUploads;
      return new Response(null, { status: 200, headers: { Location: `https://upload.drive.test/drv_${seq}` } });
    }
    if (u.startsWith('https://upload.drive.test/')) {
      const seqMatch = u.match(/drv_(\d+)/);
      const id = `drv_file_${seqMatch ? seqMatch[1] : counters.driveUploads}`;
      return new Response(
        JSON.stringify({ id, name: `${id}.mp4`, webViewLink: `https://drive.google.com/file/d/${id}/view` }),
        { status: 200 }
      );
    }
    if (u.includes('drive/v3/files/') && u.includes('?alt=media')) {
      return new Response(init?.method === 'HEAD' ? null : Buffer.from(validMp4), {
        status: 206,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': String(validMp4.byteLength),
          'Content-Range': `bytes 0-${validMp4.byteLength - 1}/${validMp4.byteLength}`,
        },
      });
    }
    if (u.includes('drive/v3/files/drv_file_')) {
      const idMatch = u.match(/files\/(drv_file_\d+)/);
      const fid = idMatch ? idMatch[1] : 'drv_file_1';
      return new Response(
        JSON.stringify({
          id: fid,
          size: String(validMp4.byteLength),
          trashed: false,
          mimeType: 'video/mp4',
          webViewLink: `https://drive.google.com/file/d/${fid}/view`,
        }),
        { status: 200 }
      );
    }
    if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
      return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://gemini.upload.mock/11g' } });
    }
    if (u === 'https://gemini.upload.mock/11g') {
      return new Response(
        JSON.stringify({ file: { name: 'files/gem_11g', uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_11g', state: 'ACTIVE' } }),
        { status: 200 }
      );
    }
    if (u.includes('generativelanguage.googleapis.com/v1beta/files/') && init?.method === 'DELETE') {
      return new Response(null, { status: 204 });
    }
    if (u.includes(':generateContent')) {
      counters.geminiCalls++;
      const custom = hooks?.onGeminiGenerate?.();
      if (custom) return custom;
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'Glass Cube Refraction Study Under Studio Beam',
                      caption: 'Clear acrylic prism splitting narrow studio light beam across matte dark surface.',
                      description: 'Close-up benchtop optics demonstration highlighting angle-dependent dispersion rings.\n\n#Shorts #Optics #Science #StudioDemo',
                      hashtags: ['#Shorts', '#Optics', '#Science', '#StudioDemo'],
                      keywords: ['prism dispersion', 'optics demo', 'studio light beam', 'refraction study'],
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
    if (u.includes('upload/youtube/v3/videos')) {
      const custom = hooks?.onYtInit?.();
      if (custom) return custom;
      return new Response(null, { status: 200, headers: { Location: 'https://yt.upload.mock/sess_11g' } });
    }
    if (u.startsWith('https://yt.upload.mock/')) {
      if ((init?.headers as any)?.['Content-Range']?.startsWith('bytes */')) {
        return new Response(null, { status: 308, headers: { Range: 'bytes=0-0' } });
      }
      counters.ytInserts++;
      const custom = hooks?.onYtPut?.();
      if (custom) return custom;
      return new Response(JSON.stringify({ id: `yt_vid_${counters.ytInserts}` }), { status: 200 });
    }
    if (u.includes('youtube/v3/channels')) {
      return new Response(JSON.stringify({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU_mock_11g' } } }] }), { status: 200 });
    }
    if (u.includes('youtube/v3/playlistItems')) {
      return new Response(JSON.stringify({ items: [] }), { status: 200 });
    }
    if (u.includes('youtube/v3/videos')) {
      const custom = hooks?.onYtVideosList?.();
      if (custom) return custom;
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'yt_vid_1',
              snippet: {
                title: 'Glass Cube Refraction Study Under Studio Beam',
                description: 'Close-up benchtop optics demonstration highlighting angle-dependent dispersion rings.\n\n#Shorts #Optics #Science #StudioDemo',
                categoryId: '28',
                tags: ['prism dispersion', 'optics demo', 'studio light beam', 'refraction study'],
              },
              status: { privacyStatus: 'private', uploadStatus: 'processed' },
              processingDetails: { processingStatus: 'succeeded' },
              contentDetails: { duration: 'PT25S' },
              fileDetails: {
                videoStreams: [{ codec: 'h264', widthPixels: 720, heightPixels: 1280, frameRateFps: 30 }],
                audioStreams: [{ codec: 'aac', channelCount: 2 }],
              },
            },
          ],
        }),
        { status: 200 }
      );
    }
    return new Response('Not Found', { status: 404 });
  }) as any;
}

async function runPhase11GAudit() {
  const prevEnv = process.env.ENVIRONMENT;
  const prevPassive = process.env.PASSIVE_STAGING_MODE;
  const prevGem = process.env.GEMINI_API_KEY;
  const prevSec = process.env.ADMIN_SESSION_SECRET;
  const prevKey = process.env.ADMIN_ACCESS_KEY;
  const prevEnc = process.env.ENCRYPTION_SECRET;

  process.env.ENVIRONMENT = 'staging';
  process.env.PASSIVE_STAGING_MODE = 'true';
  process.env.GEMINI_API_KEY = 'mock_gemini_11g';
  process.env.ADMIN_SESSION_SECRET = 'mock_admin_sec_11g';
  process.env.ADMIN_ACCESS_KEY = 'mock_admin_key_11g';
  process.env.ENCRYPTION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const validMp4 = buildValidProgressiveMp4Stub();

  try {
    console.log('================================================================');
    console.log('AUTOSHORTS PHASE 11G — COMPREHENSIVE RELIABILITY & RECOVERY AUDIT');
    console.log('================================================================');

    // =========================================================================
    // TEST A — Native Provider Failure & Fallback (All 8 Scenarios + Budget/Circuit)
    // =========================================================================
    console.log('\n[Test A] Native provider failure modes, classification & Apify budget...');
    {
      const { rawDb } = makeFreshDb();
      await seedGoogleAndApify({ apifyUsageUsd: 0 });
      const origFetch = globalThis.fetch;
      const resetIg = async () => {
        await recordPublicCircuitSuccessD1();
        rawDb.prepare("UPDATE integrations_config SET config_data = '{}' WHERE service_name = 'meta'").run();
      };
      const mkPolarisHtml = (code: string, mediaUrl: string) =>
        `<html><script type="application/json" data-sjs>${JSON.stringify({
          xig_polaris_media: {
            code,
            if_not_gated_logged_out: {
              code,
              video_versions: [{ url: mediaUrl }],
              user: { username: 'creator_11g' },
            },
          },
        })}</script></html>`;

      try {
        // A1: Native succeeds
        {
          await resetIg();
          let apifyRuns = 0;
          globalThis.fetch = (async (url: any, init?: RequestInit) => {
            const u = String(url);
            if (u.includes('api.apify.com')) { apifyRuns++; return new Response('{}', { status: 500 }); }
            if (u === 'https://www.instagram.com/') {
              return new Response('<html>ig</html>', { status: 200 });
            }
            if (u.includes('instagram.com/p/TestA1')) {
              return new Response(mkPolarisHtml('TestA1', 'https://cdn.mock.test/native_ok.mp4'), { status: 200 });
            }
            if (u.includes('cdn.mock.test/native_ok.mp4')) {
              return new Response(init?.method === 'HEAD' ? null : Buffer.from(validMp4), {
                status: init?.headers && (init.headers as any).Range ? 206 : 200,
                headers: {
                  'Content-Type': 'video/mp4',
                  'Content-Length': String(validMp4.byteLength),
                  ...(init?.headers && (init.headers as any).Range ? { 'Content-Range': `bytes 0-${validMp4.byteLength - 1}/${validMp4.byteLength}` } : {}),
                },
              });
            }
            return new Response('', { status: 404 });
          }) as any;
          const res = await new CloudNativePublicReelProvider().resolve('https://www.instagram.com/reel/TestA1/', 'TestA1', { fetchFn: globalThis.fetch });
          check(res.success && res.mediaUrl === 'https://cdn.mock.test/native_ok.mp4' && apifyRuns === 0, 'Test A.1: Native provider succeeds with 0 Apify calls');
        }

        // A2: HTTP 403 classified as LOGIN_GATED without claiming private profile
        {
          await resetIg();
          globalThis.fetch = (async () => new Response('Forbidden', { status: 403 })) as any;
          const res = await new CloudNativePublicReelProvider().resolve('https://www.instagram.com/reel/TestA2/', 'TestA2', { fetchFn: globalThis.fetch });
          check(!res.success && res.status === 'LOGIN_GATED' && !res.reason?.toLowerCase().includes('post may be private'), 'Test A.2: Native HTTP 403 classified as LOGIN_GATED');
        }

        // A3: HTTP 429 classified as RATE_LIMITED
        {
          await resetIg();
          globalThis.fetch = (async () => new Response('Too Many Requests', { status: 429, headers: { 'Retry-After': '60' } })) as any;
          const res = await new CloudNativePublicReelProvider().resolve('https://www.instagram.com/reel/TestA3/', 'TestA3', { fetchFn: globalThis.fetch });
          check(!res.success && res.status === 'RATE_LIMITED', 'Test A.3: Native HTTP 429 classified as RATE_LIMITED');
        }

        // A4: Instagram /accounts/login wall redirect classified as LOGIN_GATED (not private)
        {
          await resetIg();
          globalThis.fetch = (async () => ({
            ok: true,
            status: 200,
            url: 'https://www.instagram.com/accounts/login/?next=/reel/TestA4/',
            headers: new Headers({ 'content-type': 'text/html', 'set-cookie': '' }),
            text: async () => '<html><body>Login</body></html>',
          })) as any;
          const res = await new CloudNativePublicReelProvider().resolve('https://www.instagram.com/reel/TestA4/', 'TestA4', { fetchFn: globalThis.fetch });
          check(!res.success && res.status === 'LOGIN_GATED' && !res.reason?.toLowerCase().includes('post may be private'), 'Test A.4: Instagram login wall classified as LOGIN_GATED without misclassifying account as private');
        }

        // A5: Expired CDN URL (probe returns 410 Gone) triggers clean failure without false success
        {
          await resetIg();
          globalThis.fetch = (async (url: any) => {
            const u = String(url);
            if (u === 'https://www.instagram.com/') return new Response('<html>ig</html>', { status: 200 });
            if (u.includes('instagram.com/p/TestA5')) return new Response(mkPolarisHtml('TestA5', 'https://cdn.mock.test/expired.mp4?oe=1'), { status: 200 });
            if (u.includes('cdn.mock.test/expired.mp4')) return new Response('URL signature expired', { status: 410 });
            return new Response('', { status: 404 });
          }) as any;
          const res = await MediaResolver.resolveReel('https://www.instagram.com/reel/TestA5/', { requestedProvider: 'PUBLIC_IG_NATIVE' });
          check(!res.success && !res.mediaUrl, 'Test A.5: Expired CDN URL (410) rejected cleanly with no false success');
        }

        // A6: Native provider timeout handled cleanly
        {
          await resetIg();
          globalThis.fetch = (async () => {
            const err = new Error('The operation was aborted due to timeout');
            err.name = 'AbortError';
            throw err;
          }) as any;
          const res = await new CloudNativePublicReelProvider().resolve('https://www.instagram.com/reel/TestA6/', 'TestA6', { fetchFn: globalThis.fetch });
          check(!res.success && Boolean(res.reason), 'Test A.6: Native provider timeout surfaces clear error without throwing unhandled exception');
        }

        // A7: Malformed or incomplete MP4 (0x00000000 corrupt header) rejected pre-Drive
        {
          await resetIg();
          const badMp4 = new Uint8Array(64); // zeroed ftyp
          globalThis.fetch = (async (url: any, init?: RequestInit) => {
            const u = String(url);
            if (u === 'https://www.instagram.com/') return new Response('<html>ig</html>', { status: 200 });
            if (u.includes('instagram.com/p/TestA7')) return new Response(mkPolarisHtml('TestA7', 'https://cdn.mock.test/corrupt.mp4'), { status: 200 });
            if (u.includes('cdn.mock.test/corrupt.mp4')) {
              return new Response(init?.method === 'HEAD' ? null : Buffer.from(badMp4), {
                status: 200,
                headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(badMp4.byteLength) },
              });
            }
            return new Response('', { status: 404 });
          }) as any;
          const res = await MediaResolver.resolveReel('https://www.instagram.com/reel/TestA7/', { requestedProvider: 'PUBLIC_IG_NATIVE' });
          check(!res.success && !res.mediaUrl, 'Test A.7: Malformed/corrupt MP4 stream rejected');
        }

        // A8: Empty HTTP 200 response never reports false success
        {
          await resetIg();
          globalThis.fetch = (async () => new Response('', { status: 200 })) as any;
          const probeRes = await new StandardPublicProbeProvider().resolve('https://www.instagram.com/reel/TestA8/', 'TestA8');
          const resolverRes = await MediaResolver.resolveReel('https://www.instagram.com/reel/TestA8/', {
            requestedProvider: 'PUBLIC_IG_NATIVE',
          });
          check(
            !probeRes.success && !probeRes.mediaUrl && !resolverRes.success && !resolverRes.mediaUrl,
            'Test A.8: Empty response never reports false success in StandardPublicProbeProvider or MediaResolver'
          );
        }

        // A9: $5.00 monthly cap strictly halts execution when remaining budget is below estimated cost
        {
          rawDb.prepare('UPDATE apify_accounts SET current_month_usage_usd = 4.98 WHERE id = ?').run('apify_11g');
          const tightAcc = await Repository.getApifyAccount('apify_11g');
          const mockSource = {
            id: 'src_budget_11g',
            profile_url: 'https://www.instagram.com/zackdfilms/',
            username: 'zackdfilms',
            display_name: '@zackdfilms',
            is_monitoring_enabled: false,
            is_backfill_enabled: false,
            monitoring_frequency_hours: 12,
            max_batch_size: 20,
            total_reels_discovered: 0,
            apify_account_id: 'apify_11g',
            scraper_actor_id: 'apify/instagram-scraper',
            account_privacy: 'PUBLIC' as const,
            provider_access_status: 'ACCESSIBLE' as const,
            consecutive_failures: 0,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          };
          let actorStarts = 0;
          const fetchSpy = (async (url: any) => {
            if (String(url).includes('/acts/') && String(url).includes('/runs')) {
              actorStarts++;
              return new Response(JSON.stringify({ data: { id: `run_${actorStarts}`, status: 'SUCCEEDED', defaultDatasetId: `ds_${actorStarts}` } }), { status: 201 });
            }
            return new Response('Not Found', { status: 404 });
          }) as any;
          const exhaustRes = await ApifyMediaStreamingService.recoverFreshCdnUrl(
            'BudgetBlock1',
            mockSource,
            tightAcc!,
            fetchSpy,
            { idempotencyKey: 'idem_budget_block_1', estimatedChargeUsd: 0.05 }
          );
          check(
            !exhaustRes.success && exhaustRes.code === 'APIFY_BUDGET_EXHAUSTED' && actorStarts === 0,
            'Test A.9: $5.00 monthly Apify cap strictly blocks execution when remaining budget is below cost ($0 actor starts)'
          );
        }
      } finally {
        globalThis.fetch = origFetch;
        rawDb.close();
        setD1Database(null);
      }
    }

    // =========================================================================
    // TEST B — Multiple Reel & Concurrency Handling (8 Scenarios)
    // =========================================================================
    console.log('\n[Test B] Multiple Reels, concurrent submissions & race mutexes...');
    {
      const { rawDb } = makeFreshDb();
      await seedGoogleAndApify({ manualPublishEnabled: true });
      const origFetch = globalThis.fetch;
      const counters = { driveUploads: 0, geminiCalls: 0, ytInserts: 0 };
      globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters);
      try {
        // B1: Two different Reels submitted simultaneously
        const [jobA, jobB] = await Promise.all([
          PipelineService.processSubmission({
            reelUrl: 'https://www.instagram.com/reel/SimulReelA/',
            directVideoUrl: 'https://cdn.mock.test/a.mp4',
            confirmedRights: true,
            rightsEvidence: 'Test B1 A',
            prepareForManualPublish: true,
          }),
          PipelineService.processSubmission({
            reelUrl: 'https://www.instagram.com/reel/SimulReelB/',
            directVideoUrl: 'https://cdn.mock.test/b.mp4',
            confirmedRights: true,
            rightsEvidence: 'Test B1 B',
            prepareForManualPublish: true,
          }),
        ]);
        check(
          jobA.id !== jobB.id &&
            jobA.shortcode === 'SimulReelA' &&
            jobB.shortcode === 'SimulReelB' &&
            jobA.drive_file_id !== jobB.drive_file_id &&
            counters.ytInserts === 0,
          'Test B.1: Two different Reels submitted simultaneously create distinct jobs & Drive archives cleanly (0 YT uploads)'
        );

        // B2: Same Reel submitted concurrently -> only 1 job, 1 Drive upload!
        const driveBeforeSameConcur = counters.driveUploads;
        const [same1, same2] = await Promise.all([
          PipelineService.processSubmission({
            reelUrl: 'https://www.instagram.com/reel/ConcurSame1/',
            directVideoUrl: 'https://cdn.mock.test/concur.mp4',
            confirmedRights: true,
            rightsEvidence: 'Test B2',
            prepareForManualPublish: true,
          }),
          PipelineService.processSubmission({
            reelUrl: 'https://www.instagram.com/reel/ConcurSame1/',
            directVideoUrl: 'https://cdn.mock.test/concur.mp4',
            confirmedRights: true,
            rightsEvidence: 'Test B2',
            prepareForManualPublish: true,
          }),
        ]);
        check(
          same1.id === same2.id && counters.driveUploads === driveBeforeSameConcur + 1,
          'Test B.2: Concurrent submissions of the same Reel coalesce to 1 job and 1 Drive upload'
        );

        // B3: Cross-isolate lease race prevents simultaneous worker creation
        const lockA = await Repository.tryAcquireSubmissionLease('IsoRace01', 'worker_1', 60000);
        const lockB = await Repository.tryAcquireSubmissionLease('IsoRace01', 'worker_2', 60000);
        await Repository.releaseSubmissionLease('IsoRace01', 'worker_1');
        const lockBAfter = await Repository.tryAcquireSubmissionLease('IsoRace01', 'worker_2', 60000);
        await Repository.releaseSubmissionLease('IsoRace01', 'worker_2');
        check(
          lockA === true && lockB === false && lockBAfter === true,
          'Test B.3: Cross-isolate D1 submission lease grants mutex to 1 worker and releases cleanly'
        );

        // B4: Sequential 3 different Reels
        const seqUrls = ['SeqReel001', 'SeqReel002', 'SeqReel003'];
        const seqJobs = [];
        for (const sc of seqUrls) {
          seqJobs.push(
            await PipelineService.processSubmission({
              reelUrl: `https://www.instagram.com/reel/${sc}/`,
              directVideoUrl: `https://cdn.mock.test/${sc}.mp4`,
              confirmedRights: true,
              rightsEvidence: `Test B4 ${sc}`,
              prepareForManualPublish: true,
            })
          );
        }
        check(
          new Set(seqJobs.map((j) => j.id)).size === 3 &&
            new Set(seqJobs.map((j) => j.drive_file_id)).size === 3,
          'Test B.4: Three sequential Reels produce 3 independent jobs and 3 Drive files'
        );

        // B5: Concurrent Publish Now race on SAME job -> 1 succeeds, 1 blocked, at most 1 YT insert
        const ytBeforeRace = counters.ytInserts;
        const pubResults = await Promise.allSettled([
          PipelineService.publishJobNow(jobA.id, { confirmed: true, visibility: 'private' }),
          PipelineService.publishJobNow(jobA.id, { confirmed: true, visibility: 'private' }),
        ]);
        const fulfilled = pubResults.filter((r) => r.status === 'fulfilled');
        const rejected = pubResults.filter((r) => r.status === 'rejected');
        check(
          fulfilled.length === 1 && rejected.length === 1 && counters.ytInserts === ytBeforeRace + 1,
          'Test B.5: Concurrent Publish Now race on same job executes exactly 1 YouTube upload'
        );

        // B6: Same Reel submitted again after completion returns existing completed job without duplicate upload
        const resubmit = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/SimulReelA/',
          directVideoUrl: 'https://cdn.mock.test/a.mp4',
          confirmedRights: true,
          rightsEvidence: 'Test B6',
          prepareForManualPublish: true,
        });
        check(
          resubmit.id === jobA.id && resubmit.status === 'COMPLETED' && counters.ytInserts === ytBeforeRace + 1,
          'Test B.6: Resubmitting an already-published Reel returns completed job with 0 extra uploads'
        );

        // B7: Duplicate YouTube upload reservation blocked atomically across workers
        const res1 = await GlobalPublishingGateService.evaluateAndReservePublishGate({
          source: 'MANUAL_IMMEDIATE',
          shortcode: 'UniqueQuota01',
          reelId: 'reel_UniqueQuota01',
          controlledPauseOverride: true,
        });
        const res2 = await GlobalPublishingGateService.evaluateAndReservePublishGate({
          source: 'MANUAL_IMMEDIATE',
          shortcode: 'UniqueQuota01',
          reelId: 'reel_UniqueQuota01',
          controlledPauseOverride: true,
        });
        if (res1.reservationId) {
          await GlobalPublishingGateService.releasePublishReservation(res1.reservationId);
        }
        check(
          res1.allowed && !res2.allowed,
          'Test B.7: Duplicate YouTube publish quota reservation for same shortcode rejected atomically'
        );

        // B8: One job failing does not block or corrupt unrelated jobs
        let failNextDrive = true;
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters, {
          onDriveInit: () => (failNextDrive ? new Response('Drive 500', { status: 500 }) : null),
        });
        const failingJob = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/FailIsolate1/',
          directVideoUrl: 'https://cdn.mock.test/fail.mp4',
          confirmedRights: true,
          rightsEvidence: 'Test B8 fail',
          prepareForManualPublish: true,
        });
        failNextDrive = false;
        const okAfterFail = await PipelineService.publishJobNow(jobB.id, { confirmed: true, visibility: 'private' });
        check(
          failingJob.status === 'FAILED' && okAfterFail.success && okAfterFail.job.status === 'COMPLETED',
          'Test B.8: One job Drive failure does not block or corrupt unrelated job B publishing'
        );
      } finally {
        globalThis.fetch = origFetch;
        rawDb.close();
        setD1Database(null);
      }
    }

    // =========================================================================
    // TEST C — Pipeline Failure & Recovery Across All 10 Stages
    // =========================================================================
    console.log('\n[Test C] Failure & recovery verification across all 10 pipeline stages...');
    {
      const { rawDb } = makeFreshDb();
      await seedGoogleAndApify({ manualPublishEnabled: true });
      const origFetch = globalThis.fetch;
      const counters = { driveUploads: 0, geminiCalls: 0, ytInserts: 0 };
      try {
        // Stage 1 (IG retrieval fail -> WAITING/FAILED, then recover)
        globalThis.fetch = (async () => new Response('Login required', { status: 403 })) as any;
        const j1 = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/StageOne01/',
          confirmedRights: true,
          rightsEvidence: 'Test C1',
          prepareForManualPublish: true,
        });
        check(
          (j1.status === 'WAITING_FOR_AUTHORIZED_MEDIA' || j1.status === 'FAILED') && counters.driveUploads === 0 && counters.ytInserts === 0,
          'Test C.1: Stage 1 Instagram retrieval failure halts pre-Drive with 0 uploads'
        );

        // Stage 2 (MP4 validation fails on HTML webpage sent as CDN stream)
        globalThis.fetch = (async (url: any) => {
          if (String(url).includes('cdn.mock.test/htmlpage.mp4')) {
            return new Response('<html>not a video</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
          }
          return new Response('', { status: 404 });
        }) as any;
        const j2 = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/StageTwo02/',
          directVideoUrl: 'https://cdn.mock.test/htmlpage.mp4',
          confirmedRights: true,
          rightsEvidence: 'Test C2',
          prepareForManualPublish: true,
        });
        check(
          j2.status !== 'STORED_IN_DRIVE' && j2.status !== 'COMPLETED' && !j2.drive_file_id,
          'Test C.2: Stage 2 invalid Content-Type/MP4 fails before Drive upload'
        );

        // Stage 3 (Audio/Video inspection fails when video lacks audio track)
        const noAudioMp4 = buildValidProgressiveMp4Stub({ includeAudio: false });
        globalThis.fetch = makeStandardDriveGeminiFetch(noAudioMp4, counters);
        const j3 = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/StageThree3/',
          directVideoUrl: 'https://cdn.mock.test/silent.mp4',
          confirmedRights: true,
          rightsEvidence: 'Test C3',
          prepareForManualPublish: true,
        });
        check(
          j3.status !== 'COMPLETED' && !j3.drive_file_id && (j3.error_details || '').includes('MISSING_AUDIO_TRACK'),
          'Test C.3: Stage 3 missing audio track rejected pre-Drive with MISSING_AUDIO_TRACK'
        );

        // Stage 4 (Drive upload fails -> retry recovers cleanly with 0 duplicate Drive files)
        let failDrive = true;
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters, {
          onDriveInit: () => (failDrive ? new Response('Drive 503', { status: 503 }) : null),
        });
        const j4 = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/StageFour004/',
          directVideoUrl: 'https://cdn.mock.test/s4.mp4',
          confirmedRights: true,
          rightsEvidence: 'Test C4',
          prepareForManualPublish: true,
        });
        failDrive = false;
        const rec4 = await PipelineService.diagnoseAndRecoverPendingJob(j4.id, {
          directVideoUrl: 'https://cdn.mock.test/s4.mp4',
        });
        check(
          j4.status === 'FAILED' && !j4.drive_file_id && rec4.outcome === 'RECOVERED_TO_DRIVE' && Boolean(rec4.job.drive_file_id),
          'Test C.4: Stage 4 Drive failure marks FAILED, recovers cleanly with 1 Drive file on retry'
        );

        // Stage 5 (Gemini fails -> Drive file preserved, reused on recovery with 0 extra Drive upload!)
        const driveBeforeC5 = counters.driveUploads;
        let failGemini = true;
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters, {
          onGeminiGenerate: () => (failGemini ? new Response('Gemini 500', { status: 500 }) : null),
        });
        const j5 = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/StageFive005/',
          directVideoUrl: 'https://cdn.mock.test/s5.mp4',
          confirmedRights: true,
          rightsEvidence: 'Test C5',
          prepareForManualPublish: true,
        });
        const driveAfterSub5 = counters.driveUploads;
        failGemini = false;
        const prep5 = await AiMetadataCoordinator.ensureValidatedMetadataForJob(j5.id, { geminiApiKey: 'mock_gemini_11g' });
        check(
          j5.status === 'STORED_IN_DRIVE' &&
            j5.ai_generation_status === 'FAILED' &&
            driveAfterSub5 === driveBeforeC5 + 1 &&
            Boolean(prep5.title) &&
            counters.driveUploads === driveAfterSub5,
          'Test C.5: Stage 5 Gemini failure preserves Drive archive and metadata generation succeeds with 0 extra Drive uploads'
        );

        // Stage 6 (Originality validation failure holds job & prevents YouTube upload)
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters, {
          onGeminiGenerate: () =>
            new Response(
              JSON.stringify({
                candidates: [{
                  content: {
                    parts: [{
                      text: JSON.stringify({
                        title: 'Identical Caption Copy Test #StageSix06',
                        caption: 'Identical Caption Copy Test #StageSix06',
                        description: 'Identical Caption Copy Test #StageSix06',
                        hashtags: ['#Shorts', '#Copy', '#Test'],
                        keywords: ['copy test'],
                        category: 'Entertainment',
                      }),
                    }],
                  },
                }],
              }),
              { status: 200 }
            ),
        });
        const j6 = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/StageSix006/',
          directVideoUrl: 'https://cdn.mock.test/s6.mp4',
          captionOverride: 'Identical Caption Copy Test #StageSix06',
          confirmedRights: true,
          rightsEvidence: 'Test C6',
          prepareForManualPublish: true,
        });
        const ytBeforeC6 = counters.ytInserts;
        let pubBlockedC6 = false;
        try {
          await PipelineService.publishJobNow(j6.id, { confirmed: true, visibility: 'private' });
        } catch {
          pubBlockedC6 = true;
        }
        check(
          j6.status === 'STORED_IN_DRIVE' &&
            j6.ai_originality_status !== 'PASSED' &&
            pubBlockedC6 &&
            counters.ytInserts === ytBeforeC6,
          'Test C.6: Stage 6 originality failure holds job cleanly and blocks YouTube upload'
        );

        // Stage 7 (YouTube OAuth refresh fails -> pre-upload failure, releases lock cleanly so subsequent retry works)
        await Repository.saveGoogleServiceCredentials({
          service: 'youtube',
          encryptedAccessToken: encryptToken('expired_tok'),
          encryptedRefreshToken: encryptToken('bad_refresh'),
          expiresAt: Date.now() - 60000,
          email: 'yt-test@example.com',
          channelId: 'UCtest11G',
          channelTitle: 'TestChannel11G',
          scope: 'https://www.googleapis.com/auth/youtube.upload',
        });
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters, {
          onYtRefresh: () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 }),
        });
        const ytBeforeC7 = counters.ytInserts;
        let authErrCaught = false;
        try {
          await PipelineService.publishJobNow(j5.id, { confirmed: true, visibility: 'private' });
        } catch {
          authErrCaught = true;
        }
        const regC7 = await Repository.getUploadRegistryByShortcode('StageFive005');
        check(
          authErrCaught && counters.ytInserts === ytBeforeC7 && (!regC7 || regC7.publishing_status === 'FAILED'),
          'Test C.7: Stage 7 YouTube OAuth refresh failure aborts pre-insert without leaving permanent lock'
        );

        // Restore valid YouTube OAuth for Stage 8-10
        {
          const enc = encryptToken('mock_google_tok_11g');
          await Repository.saveGoogleServiceCredentials({
            service: 'youtube',
            encryptedAccessToken: enc,
            encryptedRefreshToken: enc,
            expiresAt: Date.now() + 3600 * 1000,
            email: 'yt-test@example.com',
            channelId: 'UCtest11G',
            channelTitle: 'TestChannel11G',
            scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
          });
        }

        // Stage 8 (YouTube upload timeout / ambiguous -> enters AMBIGUOUS_UPLOAD; retry reconciles BEFORE re-upload)
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters, {
          onYtPut: () => new Response('Gateway Timeout', { status: 504 }),
        });
        let timeoutErr = false;
        try {
          await PipelineService.publishJobNow(j5.id, { confirmed: true, visibility: 'private' });
        } catch {
          timeoutErr = true;
        }
        const j5Ambig = await Repository.getUploadJobById(j5.id);
        check(
          timeoutErr && j5Ambig?.status === 'AMBIGUOUS_UPLOAD',
          'Test C.8a: Stage 8 YouTube upload timeout places job into AMBIGUOUS_UPLOAD'
        );

        // Now simulate lost session URI with video already on YouTube channel -> MUST reconcile WITHOUT another PUT!
        await Repository.updateUploadJob(j5.id, { encrypted_youtube_upload_session_uri: null });
        const ytBeforeRecon = counters.ytInserts;
        let channelChecked = false;
        globalThis.fetch = (async (url: any, init?: RequestInit) => {
          const u = String(url);
          if (u.includes('youtube/v3/channels')) {
            channelChecked = true;
            return new Response(JSON.stringify({ items: [{ contentDetails: { relatedPlaylists: { uploads: 'UU_11g' } } }] }), { status: 200 });
          }
          if (u.includes('youtube/v3/playlistItems')) {
            return new Response(
              JSON.stringify({
                items: [{
                  snippet: {
                    resourceId: { videoId: 'yt_reconciled_c8' },
                    title: j5Ambig?.ai_youtube_title || 'Glass Cube Refraction Study Under Studio Beam',
                    description: j5Ambig?.ai_youtube_description || '',
                    publishedAt: new Date().toISOString(),
                  },
                  status: { privacyStatus: 'private' },
                }],
              }),
              { status: 200 }
            );
          }
          return makeStandardDriveGeminiFetch(validMp4, counters)(url, init);
        }) as any;
        const reconRes = await PipelineService.publishJobNow(j5.id, { confirmed: true, visibility: 'private' });
        check(
          channelChecked &&
            reconRes.duplicatePrevented === true &&
            reconRes.job.youtube_video_id === 'yt_reconciled_c8' &&
            counters.ytInserts === ytBeforeRecon,
          'Test C.8b: Retry after AMBIGUOUS_UPLOAD reconciles existing channel video with 0 duplicate uploads'
        );

        // Stage 9 (YouTube processing verification polling)
        let pollAttempts = 0;
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters, {
          onYtVideosList: () => {
            pollAttempts++;
            return new Response(
              JSON.stringify({
                items: [{
                  id: 'yt_reconciled_c8',
                  snippet: {
                    title: 'Glass Cube Refraction Study Under Studio Beam',
                    description: 'Close-up benchtop optics demonstration highlighting angle-dependent dispersion rings.\n\n#Shorts #Optics #Science #StudioDemo',
                    categoryId: '28',
                  },
                  status: { privacyStatus: 'private', uploadStatus: pollAttempts === 1 ? 'uploaded' : 'processed' },
                  processingDetails: { processingStatus: pollAttempts === 1 ? 'processing' : 'succeeded' },
                  contentDetails: pollAttempts === 1 ? {} : { duration: 'PT25S' },
                  fileDetails: { videoStreams: [{ codec: 'h264', widthPixels: 720, heightPixels: 1280 }], audioStreams: [{ codec: 'aac', channelCount: 2 }] },
                }],
              }),
              { status: 200 }
            );
          },
        });
        const ytBeforeVerify = counters.ytInserts;
        const postVerify = await PipelineService.verifyPublishedUpload(j5.id, { maxPollAttempts: 3, skipDelay: true });
        check(
          pollAttempts === 2 &&
            postVerify.youtubeInspection.processingStatus === 'succeeded' &&
            postVerify.youtubeInspection.shortsEligible === true &&
            counters.ytInserts === ytBeforeVerify,
          'Test C.9: Stage 9 YouTube post-transcoding verification polls read-only without re-uploading'
        );

        // Stage 10 (D1 transient error right after videos.insert returns videoId preserves ambiguity/videoId!)
        const j10 = await PipelineService.processSubmission({
          reelUrl: 'https://www.instagram.com/reel/StageTen010/',
          directVideoUrl: 'https://cdn.mock.test/s10.mp4',
          confirmedRights: true,
          rightsEvidence: 'Test C10',
          prepareForManualPublish: true,
        });
        const origUpdate = Repository.updateUploadJob.bind(Repository);
        let failD1CompletionOnce = true;
        (Repository as any).updateUploadJob = async (id: string, patch: any) => {
          if (failD1CompletionOnce && id === j10.id && patch?.status === 'COMPLETED') {
            failD1CompletionOnce = false;
            throw new Error('SQLITE_BUSY transient D1 write failure');
          }
          return origUpdate(id, patch);
        };
        globalThis.fetch = makeStandardDriveGeminiFetch(validMp4, counters);
        let d1ErrCaught = false;
        try {
          await PipelineService.publishJobNow(j10.id, { confirmed: true, visibility: 'private' });
        } catch {
          d1ErrCaught = true;
        } finally {
          (Repository as any).updateUploadJob = origUpdate;
        }
        const j10After = await Repository.getUploadJobById(j10.id);
        const ytBeforeC10Retry = counters.ytInserts;
        const c10Recovered = await PipelineService.publishJobNow(j10.id, { confirmed: true, visibility: 'private' });
        check(
          d1ErrCaught &&
            Boolean(j10After?.youtube_video_id) &&
            c10Recovered.duplicatePrevented === true &&
            counters.ytInserts === ytBeforeC10Retry,
          'Test C.10: Transient D1 failure post-upload preserves youtube_video_id so subsequent publish call prevents duplicate upload'
        );
      } finally {
        globalThis.fetch = origFetch;
        rawDb.close();
        setD1Database(null);
      }
    }

    // =========================================================================
    // TEST D — Metadata & Rights Security
    // =========================================================================
    console.log('\n[Test D] Per-Reel rights, caption non-reuse & published metadata protection...');
    {
      const { rawDb } = makeFreshDb();
      await seedGoogleAndApify({ manualPublishEnabled: true });
      await Repository.saveRightsDeclaration({
        operatorIdentity: 'operator-11g',
        status: 'ACTIVE',
      });
      try {
        // Unconfirmed & rejected jobs blocked even with active standing declaration
        const jPend = await Repository.addUploadJob({
          id: 'job_d_pend',
          reel_id: 'reel_DPend',
          shortcode: 'DPend',
          account_username: 'standing_ok',
          caption: 'IG Raw Caption Never Publish',
          original_caption: 'IG Raw Caption Never Publish',
          original_reel_url: 'https://www.instagram.com/reel/DPend/',
          drive_file_id: 'drv_dpend',
          status: 'STORED_IN_DRIVE',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
          ai_youtube_title: 'Video Derived Art Showcase',
          ai_youtube_description: 'Video content summary. #Shorts #Art #Painting',
          ai_hashtags_json: '["#Shorts","#Art","#Painting"]',
          ai_generation_status: 'COMPLETED',
          ai_originality_status: 'PASSED',
        });
        check(!evaluatePerReelRights(jPend).allowed, 'Test D.1: Active standing declaration cannot bypass PENDING_RIGHTS_REVIEW');

        // Instagram caption never passes extractSavedValidatedMetadata as fallback
        const jCapOnly = await Repository.addUploadJob({
          id: 'job_d_cap',
          reel_id: 'reel_DCap',
          shortcode: 'DCap',
          account_username: 'creator',
          caption: 'Instagram Caption Fallback Should Fail',
          original_caption: 'Instagram Caption Fallback Should Fail',
          original_reel_url: 'https://www.instagram.com/reel/DCap/',
          status: 'STORED_IN_DRIVE',
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
          rights_evidence: 'OK',
          youtube_title: 'Instagram Caption Fallback Should Fail',
          youtube_description: 'Instagram Caption Fallback Should Fail',
        });
        check(
          AiMetadataCoordinator.extractSavedValidatedMetadata(jCapOnly) === null,
          'Test D.2: Instagram caption / legacy youtube_title without COMPLETED+PASSED AI metadata cannot pass'
        );

        // Published metadata cannot be overwritten by regenerate API (409 Conflict)
        const jPub = await Repository.addUploadJob({
          id: 'job_d_pub',
          reel_id: 'reel_DPub',
          shortcode: 'DPub',
          account_username: 'creator',
          caption: 'Orig',
          original_caption: 'Orig',
          original_reel_url: 'https://www.instagram.com/reel/DPub/',
          drive_file_id: 'drv_dpub',
          youtube_video_id: 'yt_dpub_123',
          youtube_video_url: 'https://youtube.com/shorts/yt_dpub_123',
          status: 'COMPLETED',
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
          rights_evidence: 'OK',
          ai_youtube_title: 'Locked Published Title',
          ai_youtube_description: 'Locked Published Description #Shorts #Art #Demo',
          ai_hashtags_json: '["#Shorts","#Art","#Demo"]',
          ai_generation_status: 'COMPLETED',
          ai_originality_status: 'PASSED',
        });
        const { createSessionToken } = await import('../src/lib/auth');
        const { token, payload } = createSessionToken();
        const req = new NextRequest('https://autoshorts-staging.workers.dev/api/uploads/job_d_pub/metadata/regenerate', {
          method: 'POST',
          headers: {
            cookie: `autoshorts_session=${token}; autoshorts_csrf=${payload.csrf}`,
            'x-csrf-token': payload.csrf,
          },
        });
        const regRes = await regenerateMetadataPost(req, { params: Promise.resolve({ id: jPub.id }) });
        check(
          regRes.status === 409,
          'Test D.3: Already-published YouTube video metadata cannot be regenerated/overwritten (HTTP 409)'
        );
      } finally {
        rawDb.close();
        setD1Database(null);
      }
    }

    // =========================================================================
    // TEST E — Zero-Local-SSD, Memory Bounds, Stream Cleanup & Log Hygiene
    // =========================================================================
    console.log('\n[Test E] Zero-local-SSD, memory bounds, stream cancellation & redaction...');
    {
      // E1: Static scan across entire src/ for filesystem temp/media writes
      const srcFiles: string[] = [];
      const walk = (dir: string) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) walk(full);
          else if (/\.(ts|tsx|js|jsx)$/.test(entry.name)) srcFiles.push(full);
        }
      };
      walk(path.resolve('src'));
      const diskHits = srcFiles.filter((f) =>
        /fs\.writeFile|createWriteStream|os\.tmpdir|writeFileSync/.test(fs.readFileSync(f, 'utf-8'))
      );
      check(diskHits.length === 0, `Test E.1: Zero local SSD file writes anywhere in src/ (${diskHits.length} hits)`);

      // E2: Inspect MP4 URL when server ignores Range and streams 4 MiB 200 OK -> stops & cancels stream cleanly!
      const origFetch = globalThis.fetch;
      let rangeCancelCalled = false;
      let pullsAfterCap = 0;
      try {
        globalThis.fetch = (async () => {
          let emitted = 0;
          const totalStream = 4 * 1024 * 1024;
          const chunk64k = new Uint8Array(65536);
          // Write valid ftyp + moov header in first chunk
          chunk64k.set(validMp4.subarray(0, Math.min(validMp4.byteLength, 65536)), 0);
          const stream = new ReadableStream<Uint8Array>({
            pull(ctrl) {
              if (emitted >= 512 * 1024) pullsAfterCap++;
              if (emitted >= totalStream) {
                ctrl.close();
                return;
              }
              emitted += chunk64k.byteLength;
              ctrl.enqueue(chunk64k);
            },
            cancel() {
              rangeCancelCalled = true;
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(totalStream) },
          });
        }) as any;

        const mp4Res = await inspectMp4TracksFromUrl('https://cdn.mock.test/ignored_range.mp4');
        check(
          mp4Res.valid && mp4Res.hasAudioTrack && rangeCancelCalled && pullsAfterCap === 0,
          'Test E.2: inspectMp4TracksFromUrl caps oversized 200 OK responses cleanly and cancels stream without unbounded RAM buffering'
        );
      } finally {
        globalThis.fetch = origFetch;
      }

      // E3: HTML bounded ceiling + stream cancel + mux ceiling + log redaction
      let htmlCanceled = false;
      let htmlChunks = 0;
      const bigHtml = new ReadableStream<Uint8Array>({
        pull(ctrl) {
          htmlChunks++;
          if (htmlChunks > 10) {
            ctrl.close();
            return;
          }
          ctrl.enqueue(new Uint8Array(512 * 1024).fill(65));
        },
        cancel() {
          htmlCanceled = true;
        },
      });
      const boundedHtml = await readBoundedText(new Response(bigHtml, { status: 200 }));
      const redacted = redactMediaUrl('https://scontent.cdninstagram.com/v/video.mp4?oe=ABCD1234&oh=SECRET_HASH&_nc_ht=scontent');
      check(
        MAX_PERMITTED_HTML_BYTES === 2 * 1024 * 1024 &&
          boundedHtml.truncated &&
          boundedHtml.bytesRead <= MAX_PERMITTED_HTML_BYTES &&
          htmlCanceled &&
          MAX_RAM_MUX_BYTES <= 20 * 1024 * 1024 &&
          !redacted.includes('SECRET_HASH') &&
          !redacted.includes('ABCD1234'),
        'Test E.3: Bounded HTML (2 MiB + cancel), bounded DASH mux (<= 20 MiB), and CDN signature redaction enforced'
      );
    }

    // =========================================================================
    // TEST F — Dashboard Metrics Parity & User-Facing Error Hygiene
    // =========================================================================
    console.log('\n[Test F] Dashboard metrics consistency & human-readable error translation...');
    {
      const restrictedRaw =
        '[ACCESS_RESTRICTED] [FALLBACK_FAILED after RATE_LIMITED] Primary IG: Public Instagram endpoint returned HTTP 429 Rate Limit. | Apify Fallback: Restricted access, only partial data available. Reason: This content is age-restricted based on your age or account settings. https://scontent.cdninstagram.com/v.mp4?oh=SECRET_TOK&oe=1234';
      const formattedRestricted = formatHumanReadableJobError(restrictedRaw);
      check(
        !formattedRestricted.summary.includes('[ACCESS_RESTRICTED]') &&
          !formattedRestricted.summary.includes('[FALLBACK_FAILED') &&
          !formattedRestricted.summary.includes('SECRET_TOK') &&
          formattedRestricted.summary.toLowerCase().includes('age-restricted') &&
          Boolean(formattedRestricted.recoveryAction) &&
          formatAcquisitionStatusLabel('MEDIA_ARCHIVED_AND_PUBLISHED') === 'Published',
        'Test F.1: formatHumanReadableJobError strips raw internal enum tags and signed tokens while giving clear recovery hints'
      );

      const { rawDb } = makeFreshDb();
      await seedGoogleAndApify({ manualPublishEnabled: false });
      try {
        await Repository.addUploadJob({
          id: 'job_f_pub1',
          reel_id: 'reel_MetricPub1',
          shortcode: 'MetricPub1',
          original_reel_url: 'https://www.instagram.com/reel/MetricPub1/',
          drive_file_id: 'drv_shared_metric_1',
          youtube_video_id: 'yt_metric_1',
          youtube_video_url: 'https://youtube.com/shorts/yt_metric_1',
          status: 'COMPLETED',
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
          rights_evidence: 'OK',
        });
        // Add a COMPLETED legacy row lacking a YouTube video ID -> must NOT inflate actual published count
        await Repository.addUploadJob({
          id: 'job_f_noid',
          reel_id: 'reel_MetricNoId2',
          shortcode: 'MetricNoId2',
          original_reel_url: 'https://www.instagram.com/reel/MetricNoId2/',
          drive_file_id: 'drv_noid_2',
          youtube_video_id: null,
          status: 'COMPLETED',
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
          rights_evidence: 'OK',
        });
        // Add a published drive_video_queue item sharing drv_shared_metric_1 -> Processing Stages must NOT double-count it
        rawDb
          .prepare(
            `INSERT INTO drive_video_queue (id, drive_file_id, drive_filename, drive_created_time, mime_type, size_bytes, position, queue_status)
             VALUES ('dq_shared_1', 'drv_shared_metric_1', 'reel_MetricPub1.mp4', '2026-12-02T00:00:00Z', 'video/mp4', 1024, 1, 'PUBLISHED')`
          )
          .run();

        const [metrics, overview] = await Promise.all([
          Repository.getDashboardMetrics(),
          UnifiedIngestionService.getOverview(),
        ]);
        check(
          metrics.total_videos_uploaded === 1 && overview.stages.published === 1,
          `Test F.2: YouTube Shorts Uploaded (${metrics.total_videos_uploaded}) matches Processing Stages Published (${overview.stages.published}) without inflating shared Drive items`
        );
      } finally {
        rawDb.close();
        setD1Database(null);
      }
    }

    console.log('\n================================================================');
    console.log(`PHASE 11G RELIABILITY AUDIT: ${passed} passed, ${failed} failed`);
    console.log('================================================================');
  } finally {
    if (prevEnv !== undefined) process.env.ENVIRONMENT = prevEnv;
    else delete process.env.ENVIRONMENT;
    if (prevPassive !== undefined) process.env.PASSIVE_STAGING_MODE = prevPassive;
    else delete process.env.PASSIVE_STAGING_MODE;
    if (prevGem !== undefined) process.env.GEMINI_API_KEY = prevGem;
    else delete process.env.GEMINI_API_KEY;
    if (prevSec !== undefined) process.env.ADMIN_SESSION_SECRET = prevSec;
    else delete process.env.ADMIN_SESSION_SECRET;
    if (prevKey !== undefined) process.env.ADMIN_ACCESS_KEY = prevKey;
    else delete process.env.ADMIN_ACCESS_KEY;
    if (prevEnc !== undefined) process.env.ENCRYPTION_SECRET = prevEnc;
    else delete process.env.ENCRYPTION_SECRET;
  }
}

runPhase11GAudit().catch((err) => {
  console.error('\n❌ Phase 11G audit suite failed:', err);
  process.exit(1);
});
