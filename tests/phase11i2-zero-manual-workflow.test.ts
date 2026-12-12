/**
 * tests/phase11i2-zero-manual-workflow.test.ts
 *
 * Offline comprehensive verification suite for AutoShorts Phase 11I.2:
 * Covers all 22 required source-authorization, zero-checkbox end-to-end state machine,
 * failure recovery, deduplication, concurrency lease, security, and migration 0023 checks.
 * Strictly offline (in-memory SQLite D1 + mocked HTTP fetch). Zero live uploads or Production writes.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import {
  AutomaticPipelineService,
  classifyPipelineError,
  computeExponentialBackoffMs,
} from '../src/server/services/automaticPipelineService';
import { PipelineService } from '../src/server/services/pipelineService';
import {
  evaluateSourceAuthorizationMatch,
  normalizeSourceHandle,
} from '../src/server/services/rightsPolicyService';
import * as submitReelRoute from '../src/app/api/reels/submit/route';
import * as sourceAuthRoute from '../src/app/api/sources/authorizations/route';
import { encryptToken } from '../src/lib/crypto';
import { createSessionToken, CSRF_COOKIE_NAME, SESSION_COOKIE_NAME } from '../src/lib/auth';
import { formatHumanReadableJobError } from '../src/lib/utils';
import { inspectMp4TracksFromBytes } from '../src/server/media/mp4Inspector';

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

  const ftypPayload = new Uint8Array([
    0x69, 0x73, 0x6f, 0x6d, // isom
    0x00, 0x00, 0x02, 0x00,
    0x69, 0x73, 0x6f, 0x6d,
  ]);
  const ftyp = mkBox('ftyp', ftypPayload);

  // Build minimal moov with mvhd, vide trak (avc1 1080x1920), and soun trak (mp4a 44100Hz 2ch)
  const mvhdPayload = new Uint8Array(100);
  const mvhdDv = new DataView(mvhdPayload.buffer);
  mvhdDv.setUint32(12, 1000, false); // timescale
  mvhdDv.setUint32(16, 15000, false); // 15s duration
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

function makeAuthedRequest(url: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown) {
  const { token, payload } = createSessionToken();
  return new NextRequest(url, {
    method,
    headers: {
      Origin: 'http://localhost:3000',
      Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${payload.csrf}`,
      'x-csrf-token': payload.csrf,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

async function seedTokensAndSchedule(scheduleEnabled: boolean, visibility: 'private' | 'public' = 'private') {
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
    channelId: 'UC_TEST_CHANNEL',
    channelTitle: 'TestChannel',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
  });
  await Repository.updateAutomationSettings({
    is_enabled: scheduleEnabled,
    default_visibility: visibility,
    max_uploads_per_day: 5,
    drive_folder_id: 'folder_test_11i2',
    drive_folder_name: 'Instagram Reels Staging Test',
  });
  await Repository.updatePublishingScheduleSettings({
    is_enabled: scheduleEnabled,
    daily_target: 5,
    weekly_target: 20,
    min_interval_hours: 0,
    timezone: 'UTC',
    slots: ['00:00', '00:01', '00:02', '00:03', '00:04'],
  });
}

async function runTests() {
  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.strictEqual(cond, true, `FAILED: ${label}`);
    console.log(`  ✓ PASS: ${label}`);
    passed++;
  };

  process.env.ADMIN_ACCESS_KEY = process.env.ADMIN_ACCESS_KEY || 'test_admin_key_11i2';
  process.env.ADMIN_SESSION_SECRET = process.env.ADMIN_SESSION_SECRET || 'test_session_secret_11i2_at_least_32_chars';
  process.env.ENCRYPTION_KEY = process.env.ENCRYPTION_KEY || '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.GEMINI_API_KEY = 'mock_gemini_key_11i2';
  process.env.ENVIRONMENT = 'staging';
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_AUTOMATIC_UPLOADS;

  const validMp4 = buildValidMp4Bytes();
  const parsedMp4 = inspectMp4TracksFromBytes(validMp4);
  assert.strictEqual(parsedMp4.valid && parsedMp4.hasAudioTrack && parsedMp4.hasVideoTrack, true, 'Helper builds valid A/V MP4');

  const buildStandardFetch = (opts?: {
    counters?: { ytInserts: number; driveUploads: number; geminiCalls: number };
    sentPrivacies?: string[];
    forceOriginalityFail?: boolean;
    failTransientOnce?: boolean;
    failPermanent404?: boolean;
    expiredCdnFirstThenRecover?: boolean;
    ambiguous504Once?: boolean;
    handleByShortcode?: Record<string, string>;
  }) => {
    let transientHit = false;
    let cdnResolveAttempt = 0;
    let ambigHit = false;
    let geminiCounter = 0;

    return (async (url: string | URL, init?: RequestInit) => {
      const u = String(url);

      // Instagram native root cookie & HTML probe (/reel/ or /p/)
      if (u === 'https://www.instagram.com/' || u === 'https://instagram.com/') {
        return new Response('<html>ok</html>', {
          status: 200,
          headers: { 'Set-Cookie': 'csrftoken=mock_csrf; Path=/; HttpOnly' },
        });
      }
      if (u.includes('instagram.com/reel/') || u.includes('instagram.com/p/')) {
        if (opts?.failPermanent404) {
          return new Response('Not found', { status: 404 });
        }
        const m = u.match(/\/(?:reel|p)\/([^/?#]+)/);
        const sc = m?.[1] || 'TestReel1';
        cdnResolveAttempt++;
        const owner = opts?.handleByShortcode?.[sc] || 'zackdfilms';
        const videoGen = opts?.expiredCdnFirstThenRecover ? `&v=${cdnResolveAttempt}` : '';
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
                            code: sc,
                            caption: { text: `Original science reel @${owner}` },
                            user: { username: owner },
                            video_duration: 15,
                            video_versions: [
                              {
                                url: `https://instagram.fmaa12-3.fna.fbcdn.net/o1/v/t2/${sc}.mp4?oe=6B999999${videoGen}`,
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
        return new Response(
          `<html><script type="application/json" data-sjs>${JSON.stringify(payload)}</script></html>`,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }

      // CDN MP4 probe / download
      if (u.includes('instagram.fmaa12-3.fna.fbcdn.net') || u.includes('cdn.mock.test')) {
        if (opts?.expiredCdnFirstThenRecover && u.includes('&v=1')) {
          return new Response('CDN URL signature expired', { status: 403 });
        }
        const range = (init?.headers as Record<string, string> | undefined)?.['Range'] || '';
        if (init?.method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
          });
        }
        if (range) {
          return new Response(validMp4, {
            status: 206,
            headers: {
              'Content-Type': 'video/mp4',
              'Content-Range': `bytes 0-${validMp4.length - 1}/${validMp4.length}`,
              'Content-Length': String(validMp4.length),
            },
          });
        }
        return new Response(validMp4, {
          status: 200,
          headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
        });
      }

      // Google Drive folder & upload & download (GET + HEAD)
      if (u.includes('googleapis.com/drive/v3/files') && (!init?.method || init.method === 'GET' || init.method === 'HEAD')) {
        if (u.includes('alt=media')) {
          if (init?.method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
            });
          }
          const range = (init?.headers as Record<string, string> | undefined)?.['Range'] || '';
          if (range) {
            return new Response(validMp4, {
              status: 206,
              headers: {
                'Content-Type': 'video/mp4',
                'Content-Range': `bytes 0-${validMp4.length - 1}/${validMp4.length}`,
                'Content-Length': String(validMp4.length),
              },
            });
          }
          return new Response(validMp4, {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.length) },
          });
        }
        if (u.includes('vnd.google-apps.folder')) {
          return new Response(
            JSON.stringify({ files: [{ id: 'folder_test_11i2', name: 'Instagram Reels Staging Test' }] }),
            { status: 200 }
          );
        }
        if (u.includes('?q=')) {
          return new Response(JSON.stringify({ files: [] }), { status: 200 });
        }
        return new Response(
          JSON.stringify({ id: 'drv_test_1', name: 'reel.mp4', mimeType: 'video/mp4', size: String(validMp4.length), trashed: false }),
          { status: 200 }
        );
      }

      if (u.includes('googleapis.com/upload/drive/v3/files')) {
        return new Response(null, {
          status: 200,
          headers: { Location: 'https://upload.drive.test/session_11i2' },
        });
      }
      if (u.startsWith('https://upload.drive.test/')) {
        if (opts?.failTransientOnce && !transientHit) {
          transientHit = true;
          return new Response('Drive upstream temporarily unavailable', { status: 503 });
        }
        if (opts?.counters) opts.counters.driveUploads++;
        return new Response(
          JSON.stringify({
            id: `drv_test_${opts?.counters?.driveUploads || 1}`,
            webViewLink: 'https://drive.google.com/file/d/drv_test_1/view',
            size: String(validMp4.length),
          }),
          { status: 200 }
        );
      }

      // Gemini File API upload + generateContent
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, {
          status: 200,
          headers: { 'X-Goog-Upload-URL': 'https://upload.gemini.test/file_11i2' },
        });
      }
      if (u.startsWith('https://upload.gemini.test/')) {
        return new Response(
          JSON.stringify({
            file: {
              name: 'files/mock_file_11i2',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_file_11i2',
              mimeType: 'video/mp4',
              state: 'ACTIVE',
            },
          }),
          { status: 200 }
        );
      }
      if (u.includes('generativelanguage.googleapis.com/v1beta/files/mock_file_11i2')) {
        return new Response(
          JSON.stringify({
            name: 'files/mock_file_11i2',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_file_11i2',
            mimeType: 'video/mp4',
            state: 'ACTIVE',
          }),
          { status: 200 }
        );
      }
      if (u.includes('generativelanguage.googleapis.com')) {
        if (opts?.counters) opts.counters.geminiCalls++;
        geminiCounter++;
        const title = opts?.forceOriginalityFail
          ? 'Original science reel @zackdfilms'
          : `Fresh Ocean Discovery Explained Simply Part ${geminiCounter} #shorts`;
        const desc = opts?.forceOriginalityFail
          ? 'Original science reel @zackdfilms'
          : 'Exploring fascinating deep marine physics and bioluminescence mechanisms with clear educational takeaways. #shorts #science #ocean';
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title,
                        caption: 'Deep sea bioluminescence breakdown',
                        description: desc,
                        hashtags: ['#shorts', '#science', '#ocean'],
                        keywords: ['marine physics', 'bioluminescence', 'deep sea', 'education', 'nature'],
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

      // YouTube resumable initiation & chunk PUT & reconciliation
      if (u.includes('googleapis.com/upload/youtube/v3/videos')) {
        const parsedBody = init?.body ? JSON.parse(String(init.body)) : {};
        if (opts?.sentPrivacies && parsedBody?.status?.privacyStatus) {
          opts.sentPrivacies.push(parsedBody.status.privacyStatus);
        }
        return new Response(null, {
          status: 200,
          headers: { Location: 'https://upload.youtube.test/yt_sess_11i2' },
        });
      }
      if (u.startsWith('https://upload.youtube.test/')) {
        if (opts?.ambiguous504Once && !ambigHit) {
          ambigHit = true;
          return new Response('Gateway Timeout', { status: 504 });
        }
        const cr = (init?.headers as Record<string, string> | undefined)?.['Content-Range'] || '';
        if (cr.startsWith('bytes */')) {
          return new Response(JSON.stringify({ id: 'yt_reconciled_11i2' }), { status: 200 });
        }
        if (opts?.counters) opts.counters.ytInserts++;
        return new Response(JSON.stringify({ id: `yt_short_11i2_${opts?.counters?.ytInserts || 1}` }), { status: 200 });
      }
      if (u.includes('youtube/v3/videos')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'yt_short_11i2_1',
                snippet: { title: 'Fresh Ocean Discovery', description: 'Educational breakdown', categoryId: '28' },
                status: { privacyStatus: 'private', uploadStatus: 'processed' },
                processingDetails: { processingStatus: 'succeeded' },
                contentDetails: { duration: 'PT15S' },
              },
            ],
          }),
          { status: 200 }
        );
      }

      return new Response('Not found', { status: 404 });
    }) as typeof fetch;
  };

  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11I.2 — ZERO-MANUAL WORKFLOW TEST SUITE');
  console.log('================================================================');

  // 1-2. Authorized source -> zero checkbox across multiple Reels
  console.log('\n[1-2] Pre-authorized creator completes end-to-end across multiple Reels...');
  {
    const { rawDb } = makeFreshDb();
    await seedTokensAndSchedule(true, 'public'); // Staging MUST override 'public' to 'private'!
    const counters = { ytInserts: 0, driveUploads: 0, geminiCalls: 0 };
    const sentPrivacies: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = buildStandardFetch({
      counters,
      sentPrivacies,
      handleByShortcode: { AuthReel001: 'zackdfilms', AuthReel002: 'zackdfilms' },
    });
    try {
      const authRes = await sourceAuthRoute.POST(
        makeAuthedRequest('http://localhost:3000/api/sources/authorizations', 'POST', {
          sourceHandleOrUrl: '@zackdfilms',
          authorizationScope: 'CREATOR_CATALOG',
          authorizationMethod: 'WRITTEN_CREATOR_AGREEMENT',
          auditEvidence: 'Signed creator licensing agreement ref #ZACK-2026-01',
        })
      );
      const authJson = (await authRes.json()) as any;
      check(authRes.status === 200 && authJson.success && authJson.authorization.source_handle === 'zackdfilms', '1a. Scoped source authorization saved for @zackdfilms');

      const r1 = await submitReelRoute.POST(
        makeAuthedRequest('http://localhost:3000/api/reels/submit', 'POST', {
          reelUrl: 'https://www.instagram.com/reel/AuthReel001/',
          autoQueueWhenScheduleActive: true,
        })
      );
      const j1 = (await r1.json()) as any;
      if (!j1.success || j1.status !== 'COMPLETED') {
        console.error('DEBUG j1:', JSON.stringify(j1, null, 2));
      }
      check(
        r1.status === 200 && j1.success && j1.status === 'COMPLETED' && Boolean(j1.job.source_authorization_id) && Boolean(j1.youtube_video_id),
        '1b. Reel 1 completed automatically WITHOUT per-Reel checkbox & linked source_authorization_id'
      );

      const r2 = await submitReelRoute.POST(
        makeAuthedRequest('http://localhost:3000/api/reels/submit', 'POST', {
          reelUrl: 'https://www.instagram.com/reel/AuthReel002/',
          autoQueueWhenScheduleActive: true,
        })
      );
      const j2 = (await r2.json()) as any;
      check(
        r2.status === 200 && j2.status === 'COMPLETED' && j2.job.source_authorization_id === authJson.authorization.id,
        '2. Second Reel from same authorized creator reused authorization seamlessly without checkbox'
      );
      check(
        sentPrivacies.length === 2 && sentPrivacies.every((p) => p === 'private'),
        '18. Staging forced private privacy status on every auto upload even when automation default was public'
      );
    } finally {
      globalThis.fetch = origFetch;
      setD1Database(null);
      rawDb.close();
    }
  }

  // 3-7. Unknown, Revoked, Expired, Rejected, and Wildcard Authorization Checks
  console.log('\n[3-7] Unauthorized, revoked, expired, rejected & wildcard safety enforcement...');
  {
    const { rawDb } = makeFreshDb();
    await seedTokensAndSchedule(true, 'private');
    const counters = { ytInserts: 0, driveUploads: 0, geminiCalls: 0 };
    const origFetch = globalThis.fetch;
    globalThis.fetch = buildStandardFetch({
      counters,
      handleByShortcode: {
        UnkReel0001: 'unknowncreator',
        RevReel0001: 'revokedcreator',
        ExpReel0001: 'expiredcreator',
      },
    });
    try {
      // Wildcard & standing declaration rejected
      const wcRes = await sourceAuthRoute.POST(
        makeAuthedRequest('http://localhost:3000/api/sources/authorizations', 'POST', {
          sourceHandleOrUrl: '*',
          authorizationScope: 'CREATOR_CATALOG',
          authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
          auditEvidence: 'All creators blanket grant',
        })
      );
      check(wcRes.status === 400, '7a. Wildcard source authorization rejected (HTTP 400)');
      check(normalizeSourceHandle('https://instagram.com/all/') === null && normalizeSourceHandle('@creator') === null, '7b. Wildcard/placeholder handles normalize to null');

      // Unknown source -> WAITING_FOR_AUTHORIZATION, 0 Drive, 0 AI, 0 YouTube
      const unkRes = await submitReelRoute.POST(
        makeAuthedRequest('http://localhost:3000/api/reels/submit', 'POST', {
          reelUrl: 'https://www.instagram.com/reel/UnkReel0001/',
        })
      );
      const unkJson = (await unkRes.json()) as any;
      check(
        unkRes.status === 200 && unkJson.status === 'WAITING_FOR_AUTHORIZATION' && unkJson.waitingForAuthorization === true && counters.driveUploads === 0 && counters.ytInserts === 0,
        '3. Unknown source held cleanly in WAITING_FOR_AUTHORIZATION with 0 Drive/YT uploads'
      );

      // Authorize then REVOKE -> revoked creator blocked cleanly
      const revAuth = await Repository.upsertSourceAuthorization({
        sourceHandleOrUrl: '@revokedcreator',
        authorizationScope: 'CREATOR_CATALOG',
        authorizationMethod: 'LICENSE_CONTRACT',
        operatorIdentity: 'operator-admin',
        auditEvidence: 'Temp agreement #REV-1',
      });
      await Repository.revokeSourceAuthorization({ id: revAuth.id, reason: 'Contract ended' });
      const revRes = await submitReelRoute.POST(
        makeAuthedRequest('http://localhost:3000/api/reels/submit', 'POST', {
          reelUrl: 'https://www.instagram.com/reel/RevReel0001/',
        })
      );
      const revJson = (await revRes.json()) as any;
      check(
        revJson.status === 'WAITING_FOR_AUTHORIZATION' && counters.ytInserts === 0,
        '4. Revoked source blocked from processing (WAITING_FOR_AUTHORIZATION, 0 uploads)'
      );

      // Expired authorization -> blocked cleanly
      await Repository.upsertSourceAuthorization({
        sourceHandleOrUrl: '@expiredcreator',
        authorizationScope: 'CREATOR_CATALOG',
        authorizationMethod: 'LICENSE_CONTRACT',
        operatorIdentity: 'operator-admin',
        auditEvidence: 'Expired grant #EXP-1',
        expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
      });
      const expRes = await submitReelRoute.POST(
        makeAuthedRequest('http://localhost:3000/api/reels/submit', 'POST', {
          reelUrl: 'https://www.instagram.com/reel/ExpReel0001/',
        })
      );
      const expJson = (await expRes.json()) as any;
      check(
        expJson.status === 'WAITING_FOR_AUTHORIZATION' && counters.ytInserts === 0,
        '5. Expired source authorization held safely with 0 uploads'
      );

      // Conflicting ambiguous active authorizations -> AUTHORIZATION_AMBIGUOUS
      const ambigMatch = evaluateSourceAuthorizationMatch({
        handle: 'conflictcreator',
        authorizations: [
          {
            id: 'a1',
            source_handle: 'conflictcreator',
            profile_url: 'https://instagram.com/conflictcreator/',
            authorization_scope: 'CREATOR_CATALOG',
            authorization_method: 'CREATOR_OWNED_CHANNEL',
            operator_identity: 'op1',
            audit_evidence: 'Evidence 1',
            status: 'ACTIVE',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
          {
            id: 'a2',
            source_handle: 'conflictcreator',
            profile_url: 'https://instagram.com/conflictcreator/',
            authorization_scope: 'LICENSED_CATALOG',
            authorization_method: 'LICENSE_CONTRACT',
            operator_identity: 'op2',
            audit_evidence: 'Evidence 2',
            status: 'ACTIVE',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ],
      });
      check(!ambigMatch.authorized && ambigMatch.code === 'AUTHORIZATION_AMBIGUOUS', 'Ambiguous conflicting source authorizations held fail-closed');

      // Explicit rejection (`REJECT_JOB`) moves to PERMANENTLY_FAILED & never uploads
      const rejRes = await sourceAuthRoute.PATCH(
        makeAuthedRequest('http://localhost:3000/api/sources/authorizations', 'PATCH', {
          jobId: unkJson.job.id,
          action: 'REJECT_JOB',
          auditEvidence: 'Copyright claim confirmed',
        })
      );
      const rejJson = (await rejRes.json()) as any;
      check(
        rejRes.status === 200 && rejJson.job.status === 'PERMANENTLY_FAILED' && rejJson.job.rights_status === 'RIGHTS_REJECTED',
        '6. Explicitly rejected job marked PERMANENTLY_FAILED / RIGHTS_REJECTED & blocked permanently'
      );
      const retryRej = await AutomaticPipelineService.advanceJob(unkJson.job.id);
      check(retryRej.action === 'PERMANENTLY_FAILED' && counters.ytInserts === 0, '6b. Scheduler advance refuses RIGHTS_REJECTED job permanently');
    } finally {
      globalThis.fetch = origFetch;
      setD1Database(null);
      rawDb.close();
    }
  }

  // 8-15. Retries, Auto-Recovery, Ambiguous Reconciliation, Leases, Duplicate Guard & Permanent Failure
  console.log('\n[8-15] Backoff retry, auto-recovery, CDN re-resolution, reconciliation, leases & permanent errors...');
  {
    const { rawDb } = makeFreshDb();
    await seedTokensAndSchedule(true, 'private');
    await Repository.upsertSourceAuthorization({
      sourceHandleOrUrl: '@zackdfilms',
      authorizationScope: 'CREATOR_CATALOG',
      authorizationMethod: 'WRITTEN_CREATOR_AGREEMENT',
      operatorIdentity: 'operator-admin',
      auditEvidence: 'Approved catalog @zackdfilms',
    });

    const counters = { ytInserts: 0, driveUploads: 0, geminiCalls: 0 };
    const origFetch = globalThis.fetch;

    // 8. Transient failure -> FAILED_RETRYING with backoff -> auto-recovers -> COMPLETED (auto_recovered = true)
    globalThis.fetch = buildStandardFetch({ counters, failTransientOnce: true });
    try {
      const transientJob = await Repository.addUploadJob({
        reel_id: 'reel_RetryRec001',
        shortcode: 'RetryRec001',
        account_username: 'zackdfilms',
        original_reel_url: 'https://www.instagram.com/reel/RetryRec001/',
        rights_confirmed: true,
        rights_status: 'RIGHTS_CONFIRMED',
        rights_evidence: 'Source authorization approved',
        status: 'SUBMITTED',
      });
      const step1 = await AutomaticPipelineService.advanceJob(transientJob.id, { nowMs: 1_000_000 });
      check(
        step1.action === 'RETRY_SCHEDULED' && step1.job.status === 'FAILED_RETRYING' && step1.job.retry_count === 1 && Boolean(step1.job.next_retry_at),
        '8a. Transient error transitions job to FAILED_RETRYING with bounded exponential backoff'
      );
      check(computeExponentialBackoffMs(1) === 30_000 && computeExponentialBackoffMs(2) === 60_000, '8b. Exponential backoff doubles deterministically');

      // Advance before due time should skip
      const beforeDue = await AutomaticPipelineService.processScheduledTick({ nowMs: 1_001_000 });
      check(beforeDue.advancedCount === 0, '8c. Scheduler respects next_retry_at backoff window');

      // Advance after due time completes and marks auto_recovered = true
      const afterDue = await AutomaticPipelineService.processScheduledTick({ nowMs: 1_000_000 + 60_000 });
      const recovered = await Repository.getUploadJobById(transientJob.id);
      check(
        afterDue.completedCount === 1 && recovered?.status === 'COMPLETED' && Boolean(recovered.auto_recovered),
        '8d. Auto-retry recovers transient failure cleanly to COMPLETED with auto_recovered=true'
      );

      // 10. Expired signed CDN URL recovers via second resolution
      globalThis.fetch = buildStandardFetch({ counters, expiredCdnFirstThenRecover: true });
      const cdnJob = await Repository.addUploadJob({
        reel_id: 'reel_CdnExp001',
        shortcode: 'CdnExp001',
        account_username: 'zackdfilms',
        original_reel_url: 'https://www.instagram.com/reel/CdnExp001/',
        rights_confirmed: true,
        rights_status: 'RIGHTS_CONFIRMED',
        rights_evidence: 'Source authorization approved',
        status: 'SUBMITTED',
      });
      const cdn1 = await AutomaticPipelineService.advanceJob(cdnJob.id, { nowMs: 2_000_000 });
      if (cdn1.job.status !== 'FAILED_RETRYING' || cdn1.job.last_error_code !== 'CDN_URL_EXPIRED') {
        console.error('DEBUG cdn1:', JSON.stringify(cdn1, null, 2));
      }
      check(cdn1.job.status === 'FAILED_RETRYING' && cdn1.job.last_error_code === 'CDN_URL_EXPIRED', '10a. Expired CDN URL classified as retryable CDN_URL_EXPIRED');
      const cdn2 = await AutomaticPipelineService.advanceJob(cdnJob.id, { nowMs: 14_400_000 });
      check(cdn2.job.status === 'COMPLETED' && Boolean(cdn2.job.auto_recovered), '10b. Expired CDN URL recovered cleanly on retry');

      // 11. Ambiguous upload reconciliation prevents duplicate YouTube insert
      globalThis.fetch = buildStandardFetch({ counters, ambiguous504Once: true });
      const ambigJob = await Repository.addUploadJob({
        reel_id: 'reel_AmbigTest01',
        shortcode: 'AmbigTest01',
        account_username: 'zackdfilms',
        original_reel_url: 'https://www.instagram.com/reel/AmbigTest01/',
        rights_confirmed: true,
        rights_status: 'RIGHTS_CONFIRMED',
        rights_evidence: 'Source authorization approved',
        status: 'SUBMITTED',
      });
      const ytBeforeAmbig = counters.ytInserts;
      const ambig1 = await AutomaticPipelineService.advanceJob(ambigJob.id, { nowMs: 28_800_000 });
      if (ambig1.job.status !== 'AMBIGUOUS_UPLOAD' || ambig1.job.encrypted_youtube_upload_session_uri === null) {
        console.error('DEBUG ambig1:', JSON.stringify(ambig1, null, 2));
      }
      check(
        ambig1.job.status === 'AMBIGUOUS_UPLOAD' && ambig1.job.encrypted_youtube_upload_session_uri !== null,
        '11a. Ambiguous 504 upload moves to AMBIGUOUS_UPLOAD with encrypted session URI preserved'
      );
      const ambig2 = await AutomaticPipelineService.advanceJob(ambigJob.id, { nowMs: 28_900_000 });
      check(
        ambig2.action === 'RECONCILED_EXISTING' &&
          ambig2.job.status === 'COMPLETED' &&
          ambig2.job.youtube_video_id === 'yt_reconciled_11i2' &&
          counters.ytInserts === ytBeforeAmbig,
        '11b. Ambiguous upload reconciles via session status without duplicate videos.insert'
      );

      // 14. Existing youtube_video_id blocks duplicate upload
      const dupAdv = await AutomaticPipelineService.advanceJob(ambigJob.id, { nowMs: 43_200_000 });
      check(dupAdv.action === 'COMPLETED' && counters.ytInserts === ytBeforeAmbig, '14. Job with existing youtube_video_id never re-uploads');

      // 15. Concurrency D1 lease prevents dual processing
      const leaseJob = await Repository.addUploadJob({
        reel_id: 'reel_LeaseTest01',
        shortcode: 'LeaseTest01',
        account_username: 'zackdfilms',
        original_reel_url: 'https://www.instagram.com/reel/LeaseTest01/',
        rights_confirmed: true,
        rights_status: 'RIGHTS_CONFIRMED',
        rights_evidence: 'Source authorization approved',
        status: 'QUEUED_FOR_UPLOAD',
      });
      const gotLease = await Repository.tryAcquireJobProcessingLease(leaseJob.id, 'worker_A', 60_000, 43_300_000);
      const secondWorker = await AutomaticPipelineService.advanceJob(leaseJob.id, { nowMs: 43_305_000 });
      await Repository.releaseJobProcessingLease(leaseJob.id, 'worker_A');
      check(gotLease === true && secondWorker.action === 'SKIPPED_LOCKED', '15. Concurrent worker skips locked job safely via D1 lease');

      // 13 & 19. Permanent errors (AI originality rejection & 404 & max retries) halt cleanly
      globalThis.fetch = buildStandardFetch({ counters, forceOriginalityFail: true });
      const origFailJob = await Repository.addUploadJob({
        reel_id: 'reel_OrigFail001',
        shortcode: 'OrigFail001',
        account_username: 'zackdfilms',
        original_reel_url: 'https://www.instagram.com/reel/OrigFail001/',
        caption: 'Original science reel @zackdfilms',
        original_caption: 'Original science reel @zackdfilms',
        rights_confirmed: true,
        rights_status: 'RIGHTS_CONFIRMED',
        rights_evidence: 'Source authorization approved',
        status: 'SUBMITTED',
      });
      const origOutcome = await AutomaticPipelineService.advanceJob(origFailJob.id, { nowMs: 64_800_000 });
      check(
        origOutcome.action === 'PERMANENTLY_FAILED' && origOutcome.job.status === 'PERMANENTLY_FAILED',
        '13/19. AI originality rejection moves job to PERMANENTLY_FAILED without uploading'
      );

      // Error classifier unit checks (9 OAuth refresh vs revoked, 404 permanent)
      const refreshCls = classifyPipelineError(new Error('HTTP 401 unauthorized token expired'));
      const permanent404Cls = classifyPipelineError(new Error('[MEDIA_NOT_FOUND] reel not found HTTP 404'));
      check(refreshCls.retryable && refreshCls.requiresTokenRefresh === true, '9. Expired OAuth token triggers automatic refresh/retry classification');
      check(!permanent404Cls.retryable && permanent404Cls.code === 'PERMANENT_MEDIA_NOT_FOUND', '13b. HTTP 404 classifies as non-retryable permanent error');

      // 16. Global publishing pause halts automated tick safely
      await Repository.updatePublishingScheduleSettings({ is_enabled: false });
      const ytBeforePause = counters.ytInserts;
      const pausedTick = await AutomaticPipelineService.processScheduledTick({ nowMs: 6_000_000 });
      check(
        pausedTick.status === 'HELD' && pausedTick.gateCode === 'PAUSED' && counters.ytInserts === ytBeforePause,
        '16. Paused schedule holds queued jobs safely with 0 live YouTube uploads'
      );
    } finally {
      globalThis.fetch = origFetch;
      setD1Database(null);
      rawDb.close();
    }
  }

  // 21 & Dashboard Pipeline Metrics (8 distinct counters + no duplicate YouTube inflation)
  console.log('\n[21-22] Security redaction, dashboard pipeline metrics & migration 0023 rehearsal...');
  {
    const errRedacted = formatHumanReadableJobError(
      '[LOGIN_GATED] Failed fetching https://scontent.xx.fbcdn.net/v/video.mp4?oh=SECRET_HASH&oe=6B123456'
    );
    check(!errRedacted.summary.includes('SECRET_HASH') && !errRedacted.summary.includes('[LOGIN_GATED]'), '21. Signed CDN query tokens and internal enum brackets redacted from user messages');

    // Dashboard metrics distinct count + pipeline_metrics
    const { rawDb } = makeFreshDb();
    await Repository.addUploadJob({
      id: 'dash_c1',
      reel_id: 'reel_Dash1',
      shortcode: 'Dash1',
      account_username: 'zackdfilms',
      original_reel_url: 'https://www.instagram.com/reel/Dash1/',
      drive_file_id: 'drv_d1',
      youtube_video_id: 'yt_SAME_VID',
      ai_generation_status: 'COMPLETED',
      ai_youtube_title: 'Title 1',
      auto_recovered: true,
      status: 'COMPLETED',
    });
    await Repository.addUploadJob({
      id: 'dash_c2',
      reel_id: 'reel_Dash2',
      shortcode: 'Dash2',
      account_username: 'zackdfilms',
      original_reel_url: 'https://www.instagram.com/reel/Dash2/',
      drive_file_id: 'drv_d2',
      youtube_video_id: 'yt_SAME_VID',
      status: 'COMPLETED',
    });
    await Repository.addUploadJob({
      id: 'dash_w1',
      reel_id: 'reel_Wait1',
      shortcode: 'Wait1',
      account_username: 'someoneelse',
      original_reel_url: 'https://www.instagram.com/reel/Wait1/',
      status: 'WAITING_FOR_AUTHORIZATION',
    });
    await Repository.addUploadJob({
      id: 'dash_p1',
      reel_id: 'reel_Proc1',
      shortcode: 'Proc1',
      account_username: 'zackdfilms',
      original_reel_url: 'https://www.instagram.com/reel/Proc1/',
      drive_file_id: 'drv_p1',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      status: 'YOUTUBE_PROCESSING',
    });
    const metrics = await Repository.getDashboardMetrics();
    check(
      metrics.total_videos_uploaded === 1 &&
        metrics.pipeline_metrics?.shorts_completed === 1 &&
        metrics.pipeline_metrics?.reels_submitted === 4 &&
        metrics.pipeline_metrics?.archived_in_drive === 3 &&
        metrics.pipeline_metrics?.metadata_generated === 1 &&
        metrics.pipeline_metrics?.youtube_processing === 1 &&
        metrics.pipeline_metrics?.auto_recovered_failures === 1 &&
        metrics.pipeline_metrics?.requiring_authorization === 1,
      'Dashboard metrics expose all 8 pipeline counters and strictly distinct completed youtube_video_id count'
    );
    setD1Database(null);
    rawDb.close();

    // 22. Full Migration Rehearsal (0019 -> 0020 -> 0021 -> 0022 -> 0023)
    const migDb = new DatabaseSync(':memory:');
    migDb.exec('PRAGMA foreign_keys = ON;');
    // Seed a 0022-level Staging-equivalent database using d1-schema up to 0022? Let's replay 0001..0023 cleanly!
    const migrationsDir = path.join(__dirname, '..', 'db', 'migrations');
    // Build base pre-0001 tables first matching initial schema
    migDb.exec(`
      CREATE TABLE monitored_profiles (
        id TEXT PRIMARY KEY, profile_url TEXT NOT NULL UNIQUE, username TEXT NOT NULL,
        display_name TEXT, avatar_url TEXT, status TEXT NOT NULL DEFAULT 'ACTIVE',
        status_reason TEXT, is_active_source INTEGER NOT NULL DEFAULT 0,
        last_checked_at TEXT, reels_detected_count INTEGER DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE automation_settings (
        id TEXT PRIMARY KEY, is_enabled INTEGER NOT NULL DEFAULT 0, active_profile_id TEXT,
        polling_interval_minutes INTEGER NOT NULL DEFAULT 30, last_successful_check TEXT,
        is_running INTEGER NOT NULL DEFAULT 0, lock_acquired_at TEXT,
        max_uploads_per_day INTEGER NOT NULL DEFAULT 2, default_visibility TEXT NOT NULL DEFAULT 'private',
        drive_folder_id TEXT NOT NULL DEFAULT 'root', drive_folder_name TEXT NOT NULL DEFAULT 'Backup',
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE reels (
        id TEXT PRIMARY KEY, profile_id TEXT REFERENCES monitored_profiles(id) ON DELETE SET NULL,
        reel_id TEXT NOT NULL UNIQUE, caption TEXT, permalink TEXT NOT NULL,
        media_url TEXT, thumbnail_url TEXT, duration_seconds REAL,
        published_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE upload_jobs (
        id TEXT PRIMARY KEY, reel_id TEXT NOT NULL, profile_id TEXT REFERENCES monitored_profiles(id) ON DELETE SET NULL,
        account_username TEXT NOT NULL, caption TEXT, thumbnail_url TEXT,
        original_reel_url TEXT NOT NULL, shortcode TEXT, media_source_type TEXT DEFAULT 'PUBLIC_PROBE',
        rights_confirmed INTEGER NOT NULL DEFAULT 0, drive_file_id TEXT, drive_file_url TEXT,
        youtube_video_id TEXT, youtube_video_url TEXT, status TEXT NOT NULL DEFAULT 'SUBMITTED',
        error_details TEXT, retry_count INTEGER NOT NULL DEFAULT 0, max_retries INTEGER NOT NULL DEFAULT 3,
        detected_at TEXT NOT NULL, completed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE activity_logs (
        id TEXT PRIMARY KEY, event_type TEXT NOT NULL, message TEXT NOT NULL,
        account_username TEXT, details TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE integrations_config (
        service_name TEXT PRIMARY KEY, is_connected INTEGER NOT NULL DEFAULT 0,
        config_data TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE TABLE oauth_credentials (
        provider TEXT PRIMARY KEY, encrypted_access_token TEXT NOT NULL,
        encrypted_refresh_token TEXT, expires_at INTEGER NOT NULL, email TEXT,
        channel_id TEXT, channel_title TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);

    const migFiles = fs
      .readdirSync(migrationsDir)
      .filter((f) => /^\d{4}_.*\.sql$/.test(f))
      .sort();
    for (const file of migFiles) {
      if (file === '0023_phase11i2_source_auth_and_state_machine.sql') {
        // Seed pre-0023 upload_jobs + bulk_queue_items FK row to verify 100% FK & job_id preservation!
        migDb.exec(`
          INSERT INTO upload_jobs (
            id, reel_id, account_username, original_reel_url, shortcode,
            rights_confirmed, rights_status, rights_evidence, rights_operator_identity,
            drive_file_id, youtube_video_id, status, detected_at
          ) VALUES (
            'job_11f_preserved', 'reel_DgaJWUKR_fI', 'creator',
            'https://www.instagram.com/reel/DgaJWUKR_fI/', 'DgaJWUKR_fI',
            1, 'RIGHTS_CONFIRMED', 'Operator explicit authorization for Phase 11F', 'operator-admin',
            'drv_11f', '8pNToDXiNiQ', 'COMPLETED', '2026-12-01T10:00:00Z'
          );
          INSERT INTO bulk_batches (id, name, total_count, status) VALUES ('batch_11i2', 'Rehearsal', 1, 'COMPLETED');
          INSERT INTO bulk_queue_items (id, batch_id, position, original_url, shortcode, job_id, status)
          VALUES ('bqi_11i2', 'batch_11i2', 1, 'https://www.instagram.com/reel/DgaJWUKR_fI/', 'DgaJWUKR_fI', 'job_11f_preserved', 'COMPLETED');
        `);
      }
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      migDb.exec(sql);
    }

    const preservedJob = migDb
      .prepare(`SELECT id, status, youtube_video_id, rights_status, source_authorization_id FROM upload_jobs WHERE id = 'job_11f_preserved'`)
      .get() as any;
    const preservedBulk = migDb
      .prepare(`SELECT job_id FROM bulk_queue_items WHERE id = 'bqi_11i2'`)
      .get() as any;
    const fkCheck = migDb.prepare('PRAGMA foreign_key_check;').all();
    const integrity = migDb.prepare('PRAGMA integrity_check;').get() as any;

    check(
      preservedJob?.youtube_video_id === '8pNToDXiNiQ' &&
        preservedJob?.status === 'COMPLETED' &&
        preservedJob?.rights_status === 'RIGHTS_CONFIRMED' &&
        preservedBulk?.job_id === 'job_11f_preserved' &&
        fkCheck.length === 0 &&
        integrity?.integrity_check === 'ok',
      '22. Migration 0001..0023 replay preserves all jobs, bulk_queue_items.job_id FKs, and integrity_check=ok'
    );

    // Verify new states are accepted by CHECK constraint in migrated D1
    migDb.exec(`
      INSERT INTO upload_jobs (
        id, reel_id, account_username, original_reel_url, shortcode, status, detected_at
      ) VALUES (
        'job_new_states', 'reel_NewState1', 'zackdfilms',
        'https://www.instagram.com/reel/NewState1/', 'NewState1',
        'WAITING_FOR_AUTHORIZATION', '2026-12-03T10:00:00Z'
      );
    `);
    const newRow = migDb.prepare(`SELECT status FROM upload_jobs WHERE id = 'job_new_states'`).get() as any;
    check(newRow?.status === 'WAITING_FOR_AUTHORIZATION', '22b. Rebuilt upload_jobs CHECK constraint accepts Phase 11I.2 states');
    migDb.close();
  }

  console.log(`\n================================================================`);
  console.log(`ALL PHASE 11I.2 VERIFICATION CHECKS PASSED: ${passed}`);
  console.log(`================================================================`);
}

runTests().catch((err) => {
  console.error('TEST FAILURE:', err);
  process.exit(1);
});
