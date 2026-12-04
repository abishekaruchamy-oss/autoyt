import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { DatabaseSync } from 'node:sqlite';
import {
  Repository,
  type D1Database,
  type D1PreparedStatement,
  type D1Result,
} from '../src/server/db/repository';
import { PipelineService } from '../src/server/services/pipelineService';
import { AutomaticPipelineService } from '../src/server/services/automaticPipelineService';
import { extractReelShortcode } from '../src/lib/instagramUrl';
import { createSessionToken, SESSION_COOKIE_NAME, CSRF_COOKIE_NAME } from '../src/lib/auth';
import { encryptToken } from '../src/lib/crypto';
import * as sourceAuthRoute from '../src/app/api/sources/authorizations/route';
import * as submitReelRoute from '../src/app/api/reels/submit/route';
import * as schedulerTickRoute from '../src/app/api/scheduler/tick/route';
import * as driveQueueTickRoute from '../src/app/api/drive-queue/tick/route';
import * as bulkProcessNextRoute from '../src/app/api/reels/bulk/process-next/route';
import * as oldVideosPublishRoute from '../src/app/api/old-videos/publish-next/route';
import * as uploadRetryRoute from '../src/app/api/uploads/[id]/retry/route';

function buildD1Wrapper(db: DatabaseSync): D1Database {
  const mkStmt = (sql: string, bound: unknown[] = []): D1PreparedStatement => {
    const stmt: D1PreparedStatement = {
      bind: (...values: unknown[]) => mkStmt(sql, values),
      first: async <T = unknown>() => {
        const s = db.prepare(sql);
        const row = s.get(...(bound as any[]));
        return (row as T) ?? null;
      },
      run: async () => {
        const s = db.prepare(sql);
        const res = s.run(...(bound as any[]));
        return {
          success: true,
          meta: {
            changes: Number(res.changes || 0),
            last_row_id: Number(res.lastInsertRowid || 0),
          },
        };
      },
      all: async <T = unknown>() => {
        const s = db.prepare(sql);
        const rows = s.all(...(bound as any[]));
        return { success: true, results: rows as T[] } as D1Result<T>;
      },
    };
    return stmt;
  };
  return {
    prepare: (query: string) => mkStmt(query),
    batch: async <T = unknown>(stmts: D1PreparedStatement[]) => {
      const results: D1Result<T>[] = [];
      for (const s of stmts) {
        const r = await s.all<T>();
        results.push(r);
      }
      return results;
    },
    exec: async (query: string) => {
      db.exec(query);
      return { count: 0, duration: 0 };
    },
  };
}

function makeFreshDb() {
  Repository.resetDemo();
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  const schemaPath = path.join(__dirname, '..', 'db', 'd1-schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  rawDb.exec(schemaSql);
  const d1 = buildD1Wrapper(rawDb);
  Repository.setD1Database(d1);
  return { rawDb, d1 };
}

function makeAuthedRequest(url: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', body?: unknown): NextRequest {
  const { token, payload } = createSessionToken();
  return new NextRequest(url, {
    method,
    headers: {
      Origin: new URL(url).origin,
      'Content-Type': 'application/json',
      Cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${payload.csrf}`,
      'X-CSRF-Token': payload.csrf,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

function buildValidMp4Bytes(): Uint8Array {
  const mkBox = (type: string, payload: Uint8Array) => {
    const out = new Uint8Array(8 + payload.byteLength);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, out.byteLength, false);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(payload, 8);
    return out;
  };
  const concat = (...arrs: Uint8Array[]) => {
    const total = arrs.reduce((s, a) => s + a.byteLength, 0);
    const out = new Uint8Array(total);
    let offset = 0;
    for (const a of arrs) {
      out.set(a, offset);
      offset += a.byteLength;
    }
    return out;
  };

  const ftyp = mkBox('ftyp', new Uint8Array([0x69, 0x73, 0x6f, 0x6d, 0, 0, 2, 0, 0x69, 0x73, 0x6f, 0x6d]));
  const mvhdPayload = new Uint8Array(100);
  new DataView(mvhdPayload.buffer).setUint32(12, 1000, false);
  new DataView(mvhdPayload.buffer).setUint32(16, 15000, false);
  const mvhd = mkBox('mvhd', mvhdPayload);

  const mkTrak = (handler: 'vide' | 'soun', codec: string, w = 1080, h = 1920) => {
    const tkhdPayload = new Uint8Array(84);
    new DataView(tkhdPayload.buffer).setUint32(76, w << 16, false);
    new DataView(tkhdPayload.buffer).setUint32(80, h << 16, false);
    const tkhd = mkBox('tkhd', tkhdPayload);
    const hdlrPayload = new Uint8Array(24);
    for (let i = 0; i < 4; i++) hdlrPayload[8 + i] = handler.charCodeAt(i);
    const hdlr = mkBox('hdlr', hdlrPayload);
    let stsdEntry: Uint8Array;
    if (handler === 'vide') {
      const p = new Uint8Array(78);
      new DataView(p.buffer).setUint16(24, w, false);
      new DataView(p.buffer).setUint16(26, h, false);
      stsdEntry = mkBox(codec, p);
    } else {
      const p = new Uint8Array(28);
      new DataView(p.buffer).setUint16(16, 2, false);
      new DataView(p.buffer).setUint32(24, 44100 << 16, false);
      stsdEntry = mkBox(codec, p);
    }
    const stsdHeader = new Uint8Array(8);
    new DataView(stsdHeader.buffer).setUint32(4, 1, false);
    const stsd = mkBox('stsd', concat(stsdHeader, stsdEntry));
    return mkBox('trak', concat(tkhd, mkBox('mdia', concat(hdlr, mkBox('minf', mkBox('stbl', stsd))))));
  };

  return concat(ftyp, mkBox('moov', concat(mvhd, mkTrak('vide', 'avc1', 1080, 1920), mkTrak('soun', 'mp4a'))), mkBox('mdat', new Uint8Array([1, 2, 3, 4])));
}

async function main() {
  console.log('\n================================================================');
  console.log('AUTOSHORTS PHASE 11I.4 — POST-TEST CRITICAL BUG FIXES VERIFICATION');
  console.log('================================================================\n');

  let passed = 0;
  const check = (cond: boolean, label: string) => {
    assert.strictEqual(cond, true, `FAILED: ${label}`);
    console.log(`  ✓ PASS: ${label}`);
    passed++;
  };

  const prevEnv = process.env.ENVIRONMENT;
  const prevProdMode = process.env.AUTOSHORTS_PRODUCTION_MODE;
  const prevPassive = process.env.PASSIVE_STAGING_MODE;
  const prevDisableAuto = process.env.DISABLE_AUTOMATIC_UPLOADS;
  const prevDisablePoll = process.env.DISABLE_SCHEDULED_POLLING;
  const prevDisableBf = process.env.DISABLE_AUTOMATIC_BACKFILL;
  const prevAdminKey = process.env.ADMIN_ACCESS_KEY;
  const prevAdminSec = process.env.ADMIN_SESSION_SECRET;
  const prevEncKey = process.env.ENCRYPTION_KEY;
  const prevGemKey = process.env.GEMINI_API_KEY;
  const prevCronSec = process.env.SCHEDULER_SECRET;

  process.env.ADMIN_ACCESS_KEY = 'test_admin_key_11i4';
  process.env.ADMIN_SESSION_SECRET = 'test_session_secret_11i4_at_least_32_chars';
  process.env.ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.GEMINI_API_KEY = 'mock_gemini_key_11i4';
  process.env.SCHEDULER_SECRET = 'test_scheduler_secret_11i4';
  process.env.ENVIRONMENT = 'staging';
  delete process.env.AUTOSHORTS_PRODUCTION_MODE;
  delete process.env.PASSIVE_STAGING_MODE;
  delete process.env.DISABLE_AUTOMATIC_UPLOADS;
  delete process.env.DISABLE_SCHEDULED_POLLING;
  delete process.env.DISABLE_AUTOMATIC_BACKFILL;

  try {
    // -------------------------------------------------------------------------
    // SECTION 1: Prevent Authorization Approval from Reopening Completed/Terminal Jobs (8 tests)
    // -------------------------------------------------------------------------
    console.log('[Section 1] Source authorization approval safeguards against reopening terminal jobs...');
    {
      const { rawDb } = makeFreshDb();
      try {
        // Seed jobs covering all 8 scenarios for @zackdfilms
        const pendingWaiting = await Repository.addUploadJob({
          id: 'job_pending_wait',
          reel_id: 'reel_WaitAuth11i4',
          shortcode: 'WaitAuth11i4',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/WaitAuth11i4/',
          status: 'WAITING_FOR_AUTHORIZATION',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });

        const completedNoYt = await Repository.addUploadJob({
          id: 'job_completed_1',
          reel_id: 'reel_CompJob11i4',
          shortcode: 'CompJob11i4',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/CompJob11i4/',
          status: 'COMPLETED',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
          completed_at: '2026-11-29T13:50:31.185Z',
        });

        const completedWithYt = await Repository.addUploadJob({
          id: 'job_completed_yt',
          reel_id: 'reel_CompYt11i4',
          shortcode: 'CompYt11i4',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/CompYt11i4/',
          drive_file_id: 'drv_comp_yt',
          youtube_video_id: 'yt_HIST_11i4',
          youtube_video_url: 'https://youtube.com/shorts/yt_HIST_11i4',
          status: 'COMPLETED',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
          completed_at: '2026-11-30T11:21:10.159Z',
        });

        const registryPublishedJob = await Repository.addUploadJob({
          id: 'job_reg_pub',
          reel_id: 'reel_RegPub11i4',
          shortcode: 'RegPub11i4',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/RegPub11i4/',
          status: 'STORED_IN_DRIVE',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
        await Repository.upsertUploadRegistry({
          shortcode: 'RegPub11i4',
          reel_id: 'reel_RegPub11i4',
          drive_file_id: 'drv_reg_1',
          youtube_video_id: 'yt_REG_11i4',
          youtube_video_url: 'https://youtube.com/shorts/yt_REG_11i4',
          publishing_status: 'PUBLISHED',
          job_id: registryPublishedJob.id,
        });

        const permFailedJob = await Repository.addUploadJob({
          id: 'job_perm_fail',
          reel_id: 'reel_PermFail11i4',
          shortcode: 'PermFail11i4',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/PermFail11i4/',
          status: 'PERMANENTLY_FAILED',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
          permanent_failure_reason: 'HTTP 404 permanent media unavailable',
        });

        // 1-5: POST authorization approval
        const postRes = await sourceAuthRoute.POST(
          makeAuthedRequest('https://localhost/api/sources/authorizations', 'POST', {
            sourceHandleOrUrl: '@zackdfilms',
            authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
            authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
            auditEvidence: 'Explicit operator confirmation for @zackdfilms test',
            approveWaitingJobs: true,
            autoAdvance: false,
          })
        );
        const postJson = (await postRes.json()) as any;
        check(
          postRes.status === 200 &&
            postJson.success === true &&
            Array.isArray(postJson.approvedWaitingJobIds) &&
            postJson.approvedWaitingJobIds.length === 1 &&
            postJson.approvedWaitingJobIds[0] === pendingWaiting.id,
          '1.1. Only pending WAITING_FOR_AUTHORIZATION job advanced to RIGHTS_VALIDATED'
        );

        const afterPending = await Repository.getUploadJobById(pendingWaiting.id);
        const afterComp1 = await Repository.getUploadJobById(completedNoYt.id);
        const afterCompYt = await Repository.getUploadJobById(completedWithYt.id);
        const afterRegPub = await Repository.getUploadJobById(registryPublishedJob.id);
        const afterPermFail = await Repository.getUploadJobById(permFailedJob.id);

        check(afterPending?.status === 'RIGHTS_VALIDATED' && afterPending.rights_status === 'RIGHTS_CONFIRMED', '1.1b. Pending job updated cleanly');
        check(afterComp1?.status === 'COMPLETED' && afterComp1.rights_status === 'PENDING_RIGHTS_REVIEW', '1.2. Completed job cannot be modified');
        check(
          afterCompYt?.status === 'COMPLETED' &&
            afterCompYt.youtube_video_id === 'yt_HIST_11i4' &&
            afterCompYt.drive_file_id === 'drv_comp_yt' &&
            afterCompYt.completed_at === '2026-11-30T11:21:10.159Z',
          '1.3. Completed job with YouTube ID retains status, YouTube ID, Drive ID & timestamp'
        );
        check(afterRegPub?.status === 'STORED_IN_DRIVE' && afterRegPub.rights_status === 'PENDING_RIGHTS_REVIEW', '1.4. Job with PUBLISHED upload_registry entry cannot be modified');
        check(afterPermFail?.status === 'PERMANENTLY_FAILED' && afterPermFail.rights_status === 'PENDING_RIGHTS_REVIEW', '1.5. Permanently failed job cannot be automatically reopened');

        // Direct PATCH on completed/registry/permFailed must fail closed (409)
        const patchComp = await sourceAuthRoute.PATCH(
          makeAuthedRequest('https://localhost/api/sources/authorizations', 'PATCH', {
            jobId: completedWithYt.id,
            action: 'APPROVE_JOB_ONLY',
          })
        );
        check(patchComp.status === 409, '1.3b. Direct PATCH approval on COMPLETED job returns HTTP 409');

        // 7. Repeated approval request is idempotent
        const repeatPost = await sourceAuthRoute.POST(
          makeAuthedRequest('https://localhost/api/sources/authorizations', 'POST', {
            sourceHandleOrUrl: '@zackdfilms',
            authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
            authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
            auditEvidence: 'Explicit operator confirmation for @zackdfilms test',
            approveWaitingJobs: true,
            autoAdvance: false,
          })
        );
        const repeatJson = (await repeatPost.json()) as any;
        check(
          repeatPost.status === 200 && Array.isArray(repeatJson.approvedWaitingJobIds) && repeatJson.approvedWaitingJobIds.length === 0,
          '1.7. Repeated authorization approval is idempotent (0 duplicate modifications)'
        );

        // 8. Concurrent approval requests cannot reopen terminal jobs or duplicate updates
        const pending2 = await Repository.addUploadJob({
          id: 'job_conc_wait',
          reel_id: 'reel_ConcWait11i4',
          shortcode: 'ConcWait11i4',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/ConcWait11i4/',
          status: 'WAITING_FOR_AUTHORIZATION',
          rights_confirmed: false,
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
        const [c1, c2, cComp] = await Promise.all([
          sourceAuthRoute.PATCH(
            makeAuthedRequest('https://localhost/api/sources/authorizations', 'PATCH', {
              jobId: pending2.id,
              action: 'APPROVE_JOB_ONLY',
              autoAdvance: false,
            })
          ),
          sourceAuthRoute.PATCH(
            makeAuthedRequest('https://localhost/api/sources/authorizations', 'PATCH', {
              jobId: pending2.id,
              action: 'APPROVE_JOB_ONLY',
              autoAdvance: false,
            })
          ),
          sourceAuthRoute.POST(
            makeAuthedRequest('https://localhost/api/sources/authorizations', 'POST', {
              sourceHandleOrUrl: '@zackdfilms',
              authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
              authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
              auditEvidence: 'Concurrent POST run',
              approveWaitingJobs: true,
              autoAdvance: false,
            })
          ),
        ]);
        const compAfterConc = await Repository.getUploadJobById(completedWithYt.id);
        check(
          [200, 409].includes(c1.status) &&
            [200, 409].includes(c2.status) &&
            cComp.status === 200 &&
            compAfterConc?.status === 'COMPLETED' &&
            compAfterConc.youtube_video_id === 'yt_HIST_11i4',
          '1.8. Concurrent authorization requests preserve COMPLETED job cleanly without race corruption'
        );

        // 6. Revoked authorization does not rewrite historical publication records
        const authId = postJson.authorization.id;
        const delRes = await sourceAuthRoute.DELETE(
          makeAuthedRequest(`https://localhost/api/sources/authorizations?id=${encodeURIComponent(authId)}`, 'DELETE', {
            id: authId,
            reason: 'Phase 11I.4 test revocation check',
          })
        );
        const regAfterRevoke = await Repository.getUploadRegistryByShortcode('RegPub11i4');
        const compAfterRevoke = await Repository.getUploadJobById(completedWithYt.id);
        check(
          delRes.status === 200 &&
            regAfterRevoke?.youtube_video_id === 'yt_REG_11i4' &&
            compAfterRevoke?.status === 'COMPLETED' &&
            compAfterRevoke.youtube_video_id === 'yt_HIST_11i4',
          '1.6. Revoking authorization leaves historical upload_jobs and upload_registry records intact'
        );
      } finally {
        Repository.setD1Database(null);
        rawDb.close();
      }
    }

    // -------------------------------------------------------------------------
    // SECTION 2: Username-Prefixed Instagram Reel URLs & Dedup/Auth Safety (8 tests)
    // -------------------------------------------------------------------------
    console.log('\n[Section 2] Instagram Reel URL parser formats, validation & server-side auth enforcement...');
    {
      const p1 = extractReelShortcode('https://www.instagram.com/reel/DggQrXsBJJx/');
      check(p1.isValid && p1.shortcode === 'DggQrXsBJJx' && p1.canonicalUrl === 'https://www.instagram.com/reel/DggQrXsBJJx/', '2.1. Canonical /reel/SHORTCODE/ accepted');

      const p2 = extractReelShortcode('https://www.instagram.com/zackdfilms/reel/DggQrXsBJJx/');
      check(p2.isValid && p2.shortcode === 'DggQrXsBJJx' && p2.canonicalUrl === 'https://www.instagram.com/reel/DggQrXsBJJx/', '2.2. Username-prefixed /zackdfilms/reel/DggQrXsBJJx/ normalized cleanly');

      const p3 = extractReelShortcode('https://www.instagram.com/zackdfilms/reels/DggQrXsBJJx/');
      check(p3.isValid && p3.shortcode === 'DggQrXsBJJx' && p3.canonicalUrl === 'https://www.instagram.com/reel/DggQrXsBJJx/', '2.3. Username-prefixed plural /zackdfilms/reels/DggQrXsBJJx/ accepted');

      const p4 = extractReelShortcode('https://m.instagram.com/zackdfilms/reel/DggQrXsBJJx?utm_source=ig_web_copy_link&igsh=abc');
      check(p4.isValid && p4.shortcode === 'DggQrXsBJJx' && p4.canonicalUrl === 'https://www.instagram.com/reel/DggQrXsBJJx/', '2.4. Query params & omitted trailing slash normalized to canonical');

      const p5 = extractReelShortcode('https://www.instagram.com/zackdfilms/reel/abc/');
      const p5b = extractReelShortcode('https://www.instagram.com/zackdfilms/reel/DggQrXsBJJx/extra/segment');
      check(!p5.isValid && !p5b.isValid, '2.5. Invalid shortcodes and malformed deep paths rejected');

      const p6 = extractReelShortcode('https://evil-instagram.com/zackdfilms/reel/DggQrXsBJJx/');
      check(!p6.isValid, '2.6. Wrong hostname rejected fail-closed');

      const p7a = extractReelShortcode('https://www.instagram.com/zackdfilms/');
      const p7b = extractReelShortcode('https://www.instagram.com/zackdfilms/reels/');
      check(!p7a.isValid && !p7b.isValid, '2.7. Profile homepage without Reel shortcode rejected');

      // 2.8 Duplicate detection across alternate URL forms & untrusted URL username never grants auth
      const { rawDb } = makeFreshDb();
      const origFetch = globalThis.fetch;
      try {
        await Repository.upsertUploadRegistry({
          shortcode: 'DggQrXsBJJx',
          reel_id: 'reel_DggQrXsBJJx',
          drive_file_id: 'drv_dup_11i4',
          youtube_video_id: 'Ozixoa1XjZQ',
          youtube_video_url: 'https://youtube.com/shorts/Ozixoa1XjZQ',
          publishing_status: 'PUBLISHED',
        });
        await Repository.addUploadJob({
          id: 'job_dgg_existing',
          reel_id: 'reel_DggQrXsBJJx',
          shortcode: 'DggQrXsBJJx',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/DggQrXsBJJx/',
          drive_file_id: 'drv_dup_11i4',
          youtube_video_id: 'Ozixoa1XjZQ',
          youtube_video_url: 'https://youtube.com/shorts/Ozixoa1XjZQ',
          status: 'COMPLETED',
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
        });
        const altDupRes = await submitReelRoute.POST(
          makeAuthedRequest('https://localhost/api/reels/submit', 'POST', {
            reelUrl: 'https://www.instagram.com/zackdfilms/reel/DggQrXsBJJx/?utm_source=ig_web_copy_link',
          })
        );
        const altDupJson = (await altDupRes.json()) as any;
        check(
          altDupRes.status === 200 &&
            altDupJson.duplicate === true &&
            altDupJson.status === 'DUPLICATE_ALREADY_PUBLISHED' &&
            altDupJson.youtube_video_id === 'Ozixoa1XjZQ' &&
            altDupJson.job.id === 'job_dgg_existing',
          '2.8a. Duplicate submission using username-prefixed URL resolves to existing COMPLETED job with 0 new uploads'
        );

        // Authorized handle `@zackdfilms` in DB, URL spoofs `https://www.instagram.com/zackdfilms/reel/SpoofUrl99/`
        // while server-resolved creator is `@unauthorizedcreator` -> MUST hold in WAITING_FOR_AUTHORIZATION!
        await Repository.upsertSourceAuthorization({
          sourceHandleOrUrl: '@zackdfilms',
          authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
          authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
          operatorIdentity: 'operator-admin',
          auditEvidence: 'Valid zackdfilms scope only',
        });
        const validMp4 = buildValidMp4Bytes();
        globalThis.fetch = (async (url: any) => {
          const u = String(url);
          if (u === 'https://www.instagram.com/') return new Response('<html>ig</html>', { status: 200 });
          if (u.includes('instagram.com/p/SpoofUrl99') || u.includes('instagram.com/reel/SpoofUrl99')) {
            return new Response(
              `<html><script type="application/json" data-sjs>${JSON.stringify({
                xig_polaris_media: {
                  code: 'SpoofUrl99',
                  if_not_gated_logged_out: {
                    code: 'SpoofUrl99',
                    video_versions: [{ url: 'https://scontent.xx.fbcdn.net/v/spoof.mp4' }],
                    user: { username: 'unauthorizedcreator' },
                    caption: { text: 'Not Zack video' },
                  },
                },
              })}</script></html>`,
              { status: 200 }
            );
          }
          if (u.includes('scontent.xx.fbcdn.net')) {
            return new Response(Buffer.from(validMp4), {
              status: 206,
              headers: {
                'Content-Type': 'video/mp4',
                'Content-Length': String(validMp4.byteLength),
                'Content-Range': `bytes 0-${validMp4.byteLength - 1}/${validMp4.byteLength}`,
              },
            });
          }
          return new Response('', { status: 404 });
        }) as any;

        const spoofRes = await submitReelRoute.POST(
          makeAuthedRequest('https://localhost/api/reels/submit', 'POST', {
            reelUrl: 'https://www.instagram.com/zackdfilms/reel/SpoofUrl99/',
          })
        );
        const spoofJson = (await spoofRes.json()) as any;
        check(
          spoofRes.status === 200 && spoofJson.status === 'WAITING_FOR_AUTHORIZATION' && spoofJson.waitingForAuthorization === true,
          '2.8b. Username in URL is never trusted for authorization when server resolves another creator handle'
        );
      } finally {
        globalThis.fetch = origFetch;
        Repository.setD1Database(null);
        rawDb.close();
      }
    }

    // -------------------------------------------------------------------------
    // SECTION 3: Dashboard Needs Auth Metric Accuracy (D1 + In-Memory)
    // -------------------------------------------------------------------------
    console.log('\n[Section 3] Dashboard Needs Auth metric counts strictly WAITING_FOR_AUTHORIZATION...');
    {
      const seedMixed = async () => {
        await Repository.addUploadJob({
          id: 'na_comp',
          reel_id: 'reel_NaComp1',
          shortcode: 'NaComp1',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/NaComp1/',
          youtube_video_id: 'yt_na_comp',
          status: 'COMPLETED',
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
        await Repository.addUploadJob({
          id: 'na_perm',
          reel_id: 'reel_NaPerm1',
          shortcode: 'NaPerm1',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/NaPerm1/',
          status: 'PERMANENTLY_FAILED',
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
        await Repository.addUploadJob({
          id: 'na_hist_drv',
          reel_id: 'reel_NaHistDrv',
          shortcode: 'NaHistDrv',
          account_username: 'creator',
          original_reel_url: 'https://www.instagram.com/reel/NaHistDrv/',
          drive_file_id: 'drv_hist',
          status: 'STORED_IN_DRIVE',
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
        await Repository.addUploadJob({
          id: 'na_fail',
          reel_id: 'reel_NaFail1',
          shortcode: 'NaFail1',
          account_username: 'creator',
          original_reel_url: 'https://www.instagram.com/reel/NaFail1/',
          status: 'FAILED',
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
        await Repository.addUploadJob({
          id: 'na_wait_1',
          reel_id: 'reel_NaWait1',
          shortcode: 'NaWait1',
          account_username: 'newcreator',
          original_reel_url: 'https://www.instagram.com/reel/NaWait1/',
          status: 'WAITING_FOR_AUTHORIZATION',
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
        await Repository.addUploadJob({
          id: 'na_wait_2',
          reel_id: 'reel_NaWait2',
          shortcode: 'NaWait2',
          account_username: 'othercreator',
          original_reel_url: 'https://www.instagram.com/reel/NaWait2/',
          status: 'WAITING_FOR_AUTHORIZATION',
          rights_status: 'PENDING_RIGHTS_REVIEW',
        });
      };

      const { rawDb } = makeFreshDb();
      await seedMixed();
      const d1Metrics = await Repository.getDashboardMetrics();
      const d1WaitRow = rawDb
        .prepare(`SELECT COUNT(*) AS cnt FROM upload_jobs WHERE status = 'WAITING_FOR_AUTHORIZATION'`)
        .get() as { cnt: number };
      check(
        d1Metrics.pipeline_metrics?.requiring_authorization === 2 &&
          d1Metrics.pipeline_metrics?.requiring_authorization === d1WaitRow.cnt,
        '3.1. D1 getDashboardMetrics().pipeline_metrics.requiring_authorization matches exact WAITING_FOR_AUTHORIZATION count (2)'
      );
      Repository.setD1Database(null);
      rawDb.close();

      // In-memory store parity check
      Repository.resetDemo();
      Repository.setD1Database(null);
      await seedMixed();
      const memMetrics = await Repository.getDashboardMetrics();
      check(
        memMetrics.pipeline_metrics?.requiring_authorization === 2,
        '3.2. In-memory fallback matches D1 query exactly for requiring_authorization (2)'
      );
    }

    // -------------------------------------------------------------------------
    // SECTION 4: Passive Safety Flags & Scoped One-Shot Test Guard Enforcement
    // -------------------------------------------------------------------------
    console.log('\n[Section 4] Passive mode, DISABLE_AUTOMATIC_UPLOADS, one-shot test & Production guards...');
    {
      const { rawDb } = makeFreshDb();
      const validMp4 = buildValidMp4Bytes();
      const counters = { ytInserts: 0 };
      const origFetch = globalThis.fetch;

      globalThis.fetch = (async (url: any, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('googleapis.com/upload/youtube/v3/videos')) {
          return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.com/resumable/oneshot' } });
        }
        if (u.includes('upload.youtube.com/resumable/oneshot')) {
          counters.ytInserts++;
          return new Response(JSON.stringify({ id: `yt_oneshot_${counters.ytInserts}` }), { status: 200 });
        }
        if (u.includes('youtube/v3/videos')) {
          return new Response(
            JSON.stringify({
              items: [
                {
                  id: 'yt_oneshot_1',
                  snippet: { title: 'Physics of Jam Choices Explained #shorts', description: 'Behavioral science breakdown #Shorts', categoryId: '28' },
                  status: { privacyStatus: 'private', uploadStatus: 'processed' },
                  processingDetails: { processingStatus: 'succeeded' },
                  contentDetails: { duration: 'PT15S' },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (u.includes('scontent.xx.fbcdn.net') || u.includes('alt=media')) {
          if (init?.method === 'HEAD') {
            return new Response(null, {
              status: 200,
              headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.byteLength) },
            });
          }
          const range = (init?.headers as Record<string, string> | undefined)?.['Range'] || '';
          if (range) {
            return new Response(Buffer.from(validMp4), {
              status: 206,
              headers: {
                'Content-Type': 'video/mp4',
                'Content-Length': String(validMp4.byteLength),
                'Content-Range': `bytes 0-${validMp4.byteLength - 1}/${validMp4.byteLength}`,
              },
            });
          }
          return new Response(Buffer.from(validMp4), {
            status: 200,
            headers: { 'Content-Type': 'video/mp4', 'Content-Length': String(validMp4.byteLength) },
          });
        }
        if (u.includes('googleapis.com/drive/v3/files') && (!init?.method || init.method === 'GET' || init.method === 'HEAD')) {
          if (u.includes('vnd.google-apps.folder')) {
            return new Response(JSON.stringify({ files: [{ id: 'fld_11i4', name: 'Backup' }] }), { status: 200 });
          }
          if (u.includes('?q=')) {
            return new Response(JSON.stringify({ files: [] }), { status: 200 });
          }
          return new Response(
            JSON.stringify({ id: 'drv_11i4_1', name: 'reel.mp4', mimeType: 'video/mp4', size: String(validMp4.byteLength), trashed: false }),
            { status: 200 }
          );
        }
        if (u.includes('googleapis.com/upload/drive/v3/files')) {
          return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/resumable/drv1' } });
        }
        if (u.startsWith('https://upload.drive.test/')) {
          return new Response(
            JSON.stringify({ id: 'drv_11i4_1', webViewLink: 'https://drive.google.com/file/d/drv_11i4_1/view', size: String(validMp4.byteLength) }),
            { status: 200 }
          );
        }
        if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
          return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://upload.gemini.test/file_11i4' } });
        }
        if (u.startsWith('https://upload.gemini.test/') || u.includes('generativelanguage.googleapis.com/v1beta/files/mock_file_11i4')) {
          return new Response(
            JSON.stringify({
              file: {
                name: 'files/mock_file_11i4',
                uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_file_11i4',
                mimeType: 'video/mp4',
                state: 'ACTIVE',
              },
              name: 'files/mock_file_11i4',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_file_11i4',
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
                          title: 'Physics of Jam Choices Explained #shorts',
                          caption: 'Behavioral science breakdown of decision fatigue',
                          description: 'Exploring behavioral science decision fatigue mechanisms in everyday choices. #Shorts #Science #Psychology',
                          hashtags: ['#Shorts', '#Science', '#Psychology'],
                          keywords: ['decision fatigue', 'jam experiment', 'behavioral psychology', 'science shorts'],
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
        if (u === 'https://www.instagram.com/') {
          return new Response('<html>ig</html>', {
            status: 200,
            headers: { 'Set-Cookie': 'csrftoken=mock_csrf_11i4; Path=/; HttpOnly' },
          });
        }
        if (u.includes('instagram.com/p/') || u.includes('instagram.com/reel/')) {
          const m = u.match(/\/(?:reel|p)\/([^/?#]+)/);
          const sc = m?.[1] || 'OneShot11i4';
          return new Response(
            `<html><script type="application/json" data-sjs>${JSON.stringify({
              xig_polaris_media: {
                code: sc,
                if_not_gated_logged_out: {
                  code: sc,
                  video_duration: 15,
                  video_versions: [{ url: `https://scontent.xx.fbcdn.net/v/${sc}.mp4`, width: 1080, height: 1920, type: 101 }],
                  user: { username: 'zackdfilms' },
                  caption: { text: 'Original jam study reel' },
                },
              },
            })}</script></html>`,
            { status: 200, headers: { 'Content-Type': 'text/html' } }
          );
        }
        return new Response('{}', { status: 200 });
      }) as any;

      try {
        await Repository.saveGoogleServiceCredentials({
          service: 'drive',
          encryptedAccessToken: encryptToken('mock_drv_tok'),
          encryptedRefreshToken: encryptToken('mock_drv_ref'),
          expiresAt: Date.now() + 3600_000,
          email: 'drv@test.local',
          scope: 'https://www.googleapis.com/auth/drive.file',
        });
        await Repository.saveGoogleServiceCredentials({
          service: 'youtube',
          encryptedAccessToken: encryptToken('mock_yt_tok'),
          encryptedRefreshToken: encryptToken('mock_yt_ref'),
          expiresAt: Date.now() + 3600_000,
          email: 'yt@test.local',
          channelId: 'UCggMo0wtdbONWOM-aKns4uA',
          channelTitle: 'Tfilm',
          scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
        });
        await Repository.updatePublishingScheduleSettings({
          is_enabled: true,
          daily_target: 5,
          weekly_target: 20,
          slots: ['00:01', '05:00', '10:00', '15:00', '20:00'],
          min_interval_hours: 0,
        });
        await Repository.upsertSourceAuthorization({
          sourceHandleOrUrl: '@zackdfilms',
          authorizationScope: 'EXPLICIT_SOURCE_HANDLE',
          authorizationMethod: 'OPERATOR_ATTESTED_CATALOG_SCOPE',
          operatorIdentity: 'operator-admin',
          auditEvidence: 'Valid zackdfilms Staging test',
        });

        // Pre-seed unrelated queued job that MUST NEVER upload during passive / one-shot test
        const unrelatedQueued = await Repository.addUploadJob({
          id: 'job_unrelated_q',
          reel_id: 'reel_UnrelQ01',
          shortcode: 'UnrelQ01',
          account_username: 'zackdfilms',
          original_reel_url: 'https://www.instagram.com/reel/UnrelQ01/',
          drive_file_id: 'drv_unrel_1',
          status: 'STORED_IN_DRIVE',
          rights_confirmed: true,
          rights_status: 'RIGHTS_CONFIRMED',
          rights_evidence: 'Pre-existing stored job',
          ai_generation_status: 'COMPLETED',
          ai_originality_status: 'PASSED',
          ai_youtube_title: 'Unrelated Title',
          ai_youtube_description: 'Unrelated Description #Shorts',
        });

        // Activate passive Staging safety flags
        process.env.ENVIRONMENT = 'staging';
        process.env.PASSIVE_STAGING_MODE = 'true';
        process.env.DISABLE_AUTOMATIC_UPLOADS = 'true';
        process.env.DISABLE_SCHEDULED_POLLING = 'true';
        process.env.DISABLE_AUTOMATIC_BACKFILL = 'true';

        // 4.1 All scheduler/tick/bulk/old-videos/ordinary submit entry points blocked from uploading
        const schedRes = await schedulerTickRoute.POST(
          makeAuthedRequest('https://localhost/api/scheduler/tick', 'POST', {})
        );
        const dqRes = await driveQueueTickRoute.POST(
          makeAuthedRequest('https://localhost/api/drive-queue/tick', 'POST', { forceSlot: true })
        );
        const bulkRes = await bulkProcessNextRoute.POST(
          makeAuthedRequest('https://localhost/api/reels/bulk/process-next', 'POST', {})
        );
        const oldRes = await oldVideosPublishRoute.POST(
          makeAuthedRequest('https://localhost/api/old-videos/publish-next', 'POST', {})
        );
        const retryBlocked = await uploadRetryRoute.POST(
          makeAuthedRequest(`https://localhost/api/uploads/${unrelatedQueued.id}/retry`, 'POST', {}),
          { params: Promise.resolve({ id: unrelatedQueued.id }) }
        );
        const tickRes = await AutomaticPipelineService.processScheduledTick({
          ignoreScheduleGateForApprovedManualTest: true,
        });
        check(
          schedRes.status === 403 &&
            dqRes.status === 403 &&
            bulkRes.status === 403 &&
            oldRes.status === 403 &&
            retryBlocked.status === 403 &&
            tickRes.success === false &&
            tickRes.advancedCount === 0 &&
            counters.ytInserts === 0,
          '4.1. Passive safety flags block scheduler ticks, Drive queue ticks (even forceSlot), bulk, old-videos, ordinary retry & AutomaticPipelineService'
        );

        // Ordinary /api/reels/submit without one-shot flag must NOT upload even with schedule enabled!
        const ordinarySubmit = await submitReelRoute.POST(
          makeAuthedRequest('https://localhost/api/reels/submit', 'POST', {
            reelUrl: 'https://www.instagram.com/reel/OrdPassive11i4/',
            autoQueueWhenScheduleActive: true,
            prepareForManualPublish: true,
          })
        );
        const ordJson = (await ordinarySubmit.json()) as any;
        check(
          ordinarySubmit.status === 200 &&
            ordJson.status === 'STORED_IN_DRIVE' &&
            !ordJson.youtube_video_id &&
            counters.ytInserts === 0,
          '4.2. Ordinary /api/reels/submit under PASSIVE_STAGING_MODE+DISABLE_AUTOMATIC_UPLOADS archives cleanly with 0 YouTube uploads'
        );

        // 4.3 Controlled one-shot exception checks:
        // (a) Missing nonce/justification -> 400
        const badOneShot = await submitReelRoute.POST(
          makeAuthedRequest('https://localhost/api/reels/submit', 'POST', {
            reelUrl: 'https://www.instagram.com/reel/OneShot11i4/',
            controlledOneTimeUpload: true,
          })
        );
        check(badOneShot.status === 400, '4.3a. Controlled one-shot without idempotencyKey + justification rejected (HTTP 400)');

        // Reset schedule to PAUSED (0) so we prove single-use one-shot works ONLY for target shortcode and leaves unrelatedQueued untouched
        await Repository.updatePublishingScheduleSettings({ is_enabled: false });
        const validOneShot = await submitReelRoute.POST(
          makeAuthedRequest('https://localhost/api/reels/submit', 'POST', {
            reelUrl: 'https://www.instagram.com/zackdfilms/reel/OneShot11i4/',
            controlledOneTimeUpload: true,
            idempotencyKey: 'oneshot_nonce_unique_001',
            oneShotTestJustification: 'Authorized Phase 11I.4 unit proof of scoped single-use one-shot upload',
          })
        );
        const validOneJson = (await validOneShot.json()) as any;
        const unrelAfter = await Repository.getUploadJobById(unrelatedQueued.id);
        const auditLogs = await Repository.getActivityLogs(20);
        const hasOneShotAudit = auditLogs.some((l) => l.message.includes('CONTROLLED_ONESHOT_UPLOAD') && l.message.includes('OneShot11i4'));

        check(
          validOneShot.status === 200 &&
            validOneJson.status === 'COMPLETED' &&
            validOneJson.job.youtube_privacy_status === 'private' &&
            counters.ytInserts === 1 &&
            unrelAfter?.status === 'STORED_IN_DRIVE' &&
            !unrelAfter?.youtube_video_id &&
            hasOneShotAudit,
          '4.3b. Scoped single-use one-shot executes 1 private upload, preserves unrelated queued job, and records audit log'
        );

        // Replaying consumed nonce fails closed with HTTP 409
        const replayOneShot = await submitReelRoute.POST(
          makeAuthedRequest('https://localhost/api/reels/submit', 'POST', {
            reelUrl: 'https://www.instagram.com/reel/OneShot11i4/',
            controlledOneTimeUpload: true,
            idempotencyKey: 'oneshot_nonce_unique_001',
            oneShotTestJustification: 'Replay attempt',
          })
        );
        check(replayOneShot.status === 409 && counters.ytInserts === 1, '4.3c. Consumed one-shot nonce cannot be replayed (HTTP 409)');

        // 4.4 Production rejects ALL bypasses
        process.env.ENVIRONMENT = 'production';
        process.env.AUTOSHORTS_PRODUCTION_MODE = 'true';
        const prodOneShot = await submitReelRoute.POST(
          makeAuthedRequest('https://autoshorts.local/api/reels/submit', 'POST', {
            reelUrl: 'https://www.instagram.com/reel/OneShot11i4/',
            controlledOneTimeUpload: true,
            idempotencyKey: 'prod_nonce_1',
            oneShotTestJustification: 'Attempt in production',
          })
        );
        const prodRetryOneShot = await uploadRetryRoute.POST(
          makeAuthedRequest(`https://autoshorts.local/api/uploads/${unrelatedQueued.id}/retry`, 'POST', {
            controlledOneTimeUpload: true,
          }),
          { params: Promise.resolve({ id: unrelatedQueued.id }) }
        );
        await assert.rejects(
          () =>
            PipelineService.processSubmission(
              { reelUrl: 'https://www.instagram.com/reel/ProdBypass1/', confirmedRights: true },
              { controlledOneTimeUpload: true }
            ),
          /PRODUCTION_GUARD/
        );
        check(prodOneShot.status === 403 && prodRetryOneShot.status === 403, '4.4. Production rejects controlledOneTimeUpload across both API routes and PipelineService');
      } finally {
        globalThis.fetch = origFetch;
        Repository.setD1Database(null);
        rawDb.close();
      }
    }

    console.log(`\n================================================================`);
    console.log(`PHASE 11I.4 SUITE SUMMARY: ${passed} ASSERTIONS PASSED, 0 FAILED`);
    console.log(`================================================================\n`);
  } finally {
    if (prevEnv !== undefined) process.env.ENVIRONMENT = prevEnv;
    else delete process.env.ENVIRONMENT;
    if (prevProdMode !== undefined) process.env.AUTOSHORTS_PRODUCTION_MODE = prevProdMode;
    else delete process.env.AUTOSHORTS_PRODUCTION_MODE;
    if (prevPassive !== undefined) process.env.PASSIVE_STAGING_MODE = prevPassive;
    else delete process.env.PASSIVE_STAGING_MODE;
    if (prevDisableAuto !== undefined) process.env.DISABLE_AUTOMATIC_UPLOADS = prevDisableAuto;
    else delete process.env.DISABLE_AUTOMATIC_UPLOADS;
    if (prevDisablePoll !== undefined) process.env.DISABLE_SCHEDULED_POLLING = prevDisablePoll;
    else delete process.env.DISABLE_SCHEDULED_POLLING;
    if (prevDisableBf !== undefined) process.env.DISABLE_AUTOMATIC_BACKFILL = prevDisableBf;
    else delete process.env.DISABLE_AUTOMATIC_BACKFILL;
    if (prevAdminKey !== undefined) process.env.ADMIN_ACCESS_KEY = prevAdminKey;
    else delete process.env.ADMIN_ACCESS_KEY;
    if (prevAdminSec !== undefined) process.env.ADMIN_SESSION_SECRET = prevAdminSec;
    else delete process.env.ADMIN_SESSION_SECRET;
    if (prevEncKey !== undefined) process.env.ENCRYPTION_KEY = prevEncKey;
    else delete process.env.ENCRYPTION_KEY;
    if (prevGemKey !== undefined) process.env.GEMINI_API_KEY = prevGemKey;
    else delete process.env.GEMINI_API_KEY;
    if (prevCronSec !== undefined) process.env.SCHEDULER_SECRET = prevCronSec;
    else delete process.env.SCHEDULER_SECRET;
  }
}

main().catch((err) => {
  console.error('Phase 11I.4 suite failed:', err);
  process.exit(1);
});
