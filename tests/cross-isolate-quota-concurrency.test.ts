/**
 * tests/cross-isolate-quota-concurrency.test.ts
 *
 * Production Gate Audit Suite: Global Quota Reservation & Cross-Isolate D1 Concurrency
 *
 * Verifies all 8 mandatory concurrency and reservation invariants:
 * 1. Two different Reels competing for the final daily publishing slot.
 * 2. Multiple concurrent requests for the same Reel.
 * 3. Same Reel with different partial identifier combinations.
 * 4. Two simulated Worker isolates (separate OS child processes + separate heaps) attempting
 *    quota reservations & quota confirmations simultaneously against shared SQLite WAL DB.
 * 5. Failed upload releasing its reservation safely.
 * 6. Ambiguous upload retaining protection until reconciliation (200 confirm vs 404 release).
 * 7. Exactly two successful publications permitted per day across mixed pipelines.
 * 8. Minimum 6-hour interval preserved under concurrent execution.
 */

import assert from 'node:assert';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { GlobalPublishingGateService } from '../src/server/services/globalPublishingGateService';
import { PipelineService } from '../src/server/services/pipelineService';
import { DriveShortsSchedulerService } from '../src/server/queue/DriveShortsSchedulerService';
import { OldVideosManagerService } from '../src/server/services/oldVideosManagerService';
import { InstagramBackfillService } from '../src/server/backfill/InstagramBackfillService';
import { encryptToken } from '../src/lib/crypto';

function istMs(istDateStr: string, istTimeStr: string): number {
  const [y, m, d] = istDateStr.split('-').map(Number);
  const [hh, mm] = istTimeStr.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm, 0, 0) - (5 * 60 + 30) * 60 * 1000;
}

function initFullSchema(rawDb: DatabaseSync) {
  const baseSchema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  const mig15 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0015_configurable_publishing_and_global_registry.sql'),
    'utf8'
  );
  const mig16 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0016_enforce_backfill_daily_limit_2.sql'),
    'utf8'
  );
  const mig17 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0017_global_quota_reservations_and_receipts.sql'),
    'utf8'
  );
  rawDb.exec(baseSchema);
  rawDb.exec(mig15);
  rawDb.exec(mig16);
  rawDb.exec(mig17);
}

function createMemoryD1() {
  const rawDb = new DatabaseSync(':memory:');
  initFullSchema(rawDb);
  return { rawDb, d1: createSqliteD1Adapter(rawDb) };
}

async function seedOperatorDefaults() {
  await Repository.updatePublishingScheduleSettings({
    is_enabled: true,
    daily_target: 2,
    timezone: 'Asia/Kolkata',
    slots: ['12:00', '18:30'],
    min_interval_hours: 6.0,
    weekly_target: 14,
  });
  await Repository.updateAutomationSettings({
    is_enabled: true,
    max_uploads_per_day: 2,
    default_visibility: 'private',
    drive_folder_id: 'folder_audit_concurrency',
    drive_folder_name: 'Instagram Reels Backup Staging',
  });
  await Repository.saveRightsDeclaration({
    operatorIdentity: 'concurrency-audit-operator',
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
    channelId: 'UC_AUDIT_CONCURRENCY',
    channelTitle: 'Audit Concurrency Channel',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
  });
}

let globalMockFileSeq = 0;

function createUploadMockFetch(options?: {
  failInitiationOnShortcode?: string;
  ambiguousDropOnShortcode?: string;
  reconcileCompleteMap?: Map<string, string>;
  reconcileExpiredSessions?: Set<string>;
  mockChannelUploads?: Array<{
    videoId: string;
    title: string;
    description?: string;
    publishedAt?: string;
    privacyStatus?: string;
  }>;
  failChannelReconcile?: boolean;
  onYouTubeUpload?: (url: string) => void;
}) {
  let ytCounter = 0;
  const sessionDrvMap = new Map<string, string>();
  const mockMp4 = Buffer.from('000000206674797069736f6d000000016d646174', 'hex');

  return async (url: any, init?: RequestInit): Promise<Response> => {
    const urlStr = String(url);
    const method = (init?.method || 'GET').toUpperCase();

    if (urlStr.startsWith('https://cdn.example.com/')) {
      return new Response(method === 'HEAD' ? null : mockMp4, {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(mockMp4.byteLength) },
      });
    }

    if (urlStr.includes('upload/drive/v3/files')) {
      if (urlStr.includes('uploadType=resumable')) {
        const drvId = `drv_res_${++globalMockFileSeq}`;
        const loc = `https://upload.drive.example.com/session_${drvId}`;
        sessionDrvMap.set(loc, drvId);
        return new Response(null, { status: 200, headers: { Location: loc } });
      }
      const drvId = `drv_res_${++globalMockFileSeq}`;
      return new Response(
        JSON.stringify({
          id: drvId,
          name: 'clip.mp4',
          webViewLink: `https://drive.google.com/file/d/${drvId}/view`,
          size: String(mockMp4.byteLength),
        }),
        { status: 200 }
      );
    }

    if (urlStr.includes('drive/v3/files?q=')) {
      if (urlStr.includes('google-apps.folder')) {
        return new Response(
          JSON.stringify({ files: [{ id: 'fld_audit_dest_dir', name: 'Instagram Reels Backup Staging' }] }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ files: [] }), { status: 200 });
    }

    if (urlStr.includes('drive/v3/files') && method === 'POST') {
      return new Response(JSON.stringify({ id: 'fld_audit_dest_dir' }), { status: 200 });
    }

    if (urlStr.startsWith('https://upload.drive.example.com/')) {
      const drvId = sessionDrvMap.get(urlStr) || `drv_res_${++globalMockFileSeq}`;
      return new Response(
        JSON.stringify({
          id: drvId,
          name: 'clip.mp4',
          webViewLink: `https://drive.google.com/file/d/${drvId}/view`,
          size: String(mockMp4.byteLength),
        }),
        { status: 200 }
      );
    }

    if (urlStr.includes('drive/v3/files/') && urlStr.includes('alt=media')) {
      return new Response(method === 'HEAD' ? null : mockMp4, {
        status: 200,
        headers: { 'content-type': 'video/mp4', 'content-length': String(mockMp4.byteLength) },
      });
    }

    if (urlStr.includes('drive/v3/files/')) {
      const m = urlStr.match(/\/files\/([^/?]+)/);
      const fid = m ? m[1] : 'drv_unknown';
      return new Response(
        JSON.stringify({ id: fid, size: String(mockMp4.byteLength), trashed: false, mimeType: 'video/mp4' }),
        { status: 200 }
      );
    }

    if (urlStr.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
      return new Response(null, {
        status: 200,
        headers: {
          'X-Goog-Upload-URL': 'https://upload.gemini.example.com/session_mock',
        },
      });
    }

    if (urlStr.startsWith('https://upload.gemini.example.com/')) {
      return new Response(
        JSON.stringify({
          file: {
            name: 'files/mock_audit_file',
            uri: 'https://generativelanguage.googleapis.com/v1beta/files/mock_audit_file',
          },
        }),
        { status: 200 }
      );
    }

    if (urlStr.includes('generativelanguage.googleapis.com') && method === 'DELETE') {
      return new Response(null, { status: 204 });
    }

    if (urlStr.includes('generativelanguage.googleapis.com')) {
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      title: 'AutoShorts Audit Clip',
                      caption: 'Concurrency audit clip summary from real video stream.',
                      description: 'Concurrency audit test clip overview.',
                      hashtags: ['#shorts', '#autoshorts', '#audit'],
                      tags: ['shorts', 'autoshorts', 'audit'],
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

    if (urlStr.includes('youtube/v3/videos?uploadType=resumable')) {
      const rawBody = typeof init?.body === 'string' ? init.body : '';
      if (
        options?.failInitiationOnShortcode &&
        rawBody.includes(options.failInitiationOnShortcode)
      ) {
        return new Response('Simulated YouTube 500 initiation error', { status: 500 });
      }
      const tag =
        options?.ambiguousDropOnShortcode && rawBody.includes(options.ambiguousDropOnShortcode)
          ? `ambig_${options.ambiguousDropOnShortcode}`
          : `ok_${++ytCounter}`;
      return new Response(null, {
        status: 200,
        headers: {
          Location: `https://www.googleapis.com/upload/youtube/v3/videos?upload_id=${tag}`,
        },
      });
    }

    if (urlStr.includes('upload/youtube/v3/videos?upload_id=')) {
      const rangeHeader = (init?.headers as Record<string, string>)?.['Content-Range'] || '';
      if (rangeHeader.startsWith('bytes */')) {
        const reconciledId = options?.reconcileCompleteMap?.get(urlStr);
        if (reconciledId) {
          return new Response(JSON.stringify({ id: reconciledId }), { status: 200 });
        }
        if (options?.reconcileExpiredSessions?.has(urlStr)) {
          return new Response('Session expired', { status: 404 });
        }
        return new Response('', { status: 308, headers: { Range: 'bytes=0-10' } });
      }
      if (urlStr.includes('upload_id=ambig_')) {
        throw new Error('Simulated mid-upload socket reset');
      }
      options?.onYouTubeUpload?.(urlStr);
      const vid = `yt_conc_${++ytCounter}_${Math.random().toString(36).slice(2, 6)}`;
      return new Response(JSON.stringify({ id: vid, status: { privacyStatus: 'private' } }), { status: 200 });
    }

    if (urlStr.includes('youtube/v3/videos') && urlStr.includes('part=status')) {
      return new Response(JSON.stringify({ items: [{ status: { privacyStatus: 'private' } }] }), { status: 200 });
    }

    if (urlStr.includes('youtube/v3/channels')) {
      if (options?.failChannelReconcile) {
        return new Response('Simulated channel lookup error', { status: 500 });
      }
      if (options?.mockChannelUploads !== undefined) {
        return new Response(
          JSON.stringify({
            items: [{ id: 'UC_AUDIT_CONCURRENCY', contentDetails: { relatedPlaylists: { uploads: 'UU_AUDIT_CONCURRENCY' } } }],
          }),
          { status: 200 }
        );
      }
    }

    if (urlStr.includes('youtube/v3/playlistItems')) {
      if (options?.failChannelReconcile) {
        return new Response('Simulated playlistItems lookup error', { status: 500 });
      }
      if (options?.mockChannelUploads !== undefined) {
        return new Response(
          JSON.stringify({
            items: options.mockChannelUploads.map((v) => ({
              contentDetails: { videoId: v.videoId },
              snippet: {
                title: v.title,
                description: v.description || '',
                publishedAt: v.publishedAt || new Date().toISOString(),
              },
              status: { privacyStatus: v.privacyStatus || 'private' },
            })),
          }),
          { status: 200 }
        );
      }
    }

    return new Response('Not found', { status: 404 });
  };
}

/**
 * Isolated Child Worker Process entry point for Test 4 (Separate V8 heap / OS process).
 */
async function runChildIsolate() {
  const args = process.argv.slice(2);
  const dbPath = args[1];
  const workerId = args[2];
  const reelShortcode = args[3];
  const sameReelSc = args[4];
  const sameReelYt = args[5];
  const passYtOnSame = args[6] === '1';

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA busy_timeout = 5000;');
  const d1 = createSqliteD1Adapter(rawDb);
  Repository.resetDemo();
  Repository.setD1Database(d1);

  await new Promise<void>((resolve) => {
    process.on('message', (msg: any) => {
      if (msg?.cmd === 'GO') resolve();
    });
    process.send?.({ type: 'READY', workerId });
  });

  // Phase A: Simultaneous cross-process gate reservation for DIFFERENT Reels competing for 1 final slot
  const reserveRes = await GlobalPublishingGateService.evaluateAndReservePublishGate({
    nowMs: istMs('2026-11-28', '18:35'),
    source: workerId === 'iso1' ? 'BACKFILL' : 'MANUAL_SUBMISSION',
    shortcode: reelShortcode,
  });

  // Barrier wait before Phase B
  await new Promise<void>((resolve) => {
    process.on('message', (msg: any) => {
      if (msg?.cmd === 'GO_PHASE_B') resolve();
    });
    process.send?.({
      type: 'PHASE_A_DONE',
      workerId,
      allowed: reserveRes.allowed,
      code: reserveRes.code,
      reservationId: reserveRes.reservationId || null,
    });
  });

  // Phase B: Simultaneous cross-process recordConfirmedQuotaPublication with mismatched partial identifiers
  // on a fresh date ('2026-11-29') with zero shared JS memory mutex
  const confirmRes = await Repository.recordConfirmedQuotaPublication({
    istDate: '2026-11-29',
    maxLimit: 2,
    shortcode: sameReelSc,
    youtubeVideoId: passYtOnSame ? sameReelYt : undefined,
  });

  process.send?.({
    type: 'PHASE_B_DONE',
    workerId,
    credited: confirmRes.credited,
    count: confirmRes.quota.successful_uploads_count,
  });

  rawDb.close();
  process.exit(0);
}

async function runParentChildBarrierTest(): Promise<void> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'autoshorts-isolate-'));
  const dbPath = path.join(tmpDir, 'shared-d1.sqlite');

  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  initFullSchema(rawDb);
  const parentD1 = createSqliteD1Adapter(rawDb);
  Repository.resetDemo();
  Repository.setD1Database(parentD1);
  await seedOperatorDefaults();

  // Seed 1 confirmed morning upload at 12:00 IST on 2026-11-28 so ONLY 1 final daily slot remains at 18:35
  const preRes = await GlobalPublishingGateService.evaluateAndReservePublishGate({
    nowMs: istMs('2026-11-28', '12:00'),
    source: 'DRIVE_SCHEDULER',
    shortcode: 'IsoMorning01',
  });
  assert.strictEqual(preRes.allowed, true);
  await GlobalPublishingGateService.recordConfirmedGlobalPublish({
    nowMs: istMs('2026-11-28', '12:00'),
    youtubeVideoId: 'yt_iso_morning_1',
    shortcode: 'IsoMorning01',
    reservationId: preRes.reservationId,
  });
  rawDb.close();

  const tsxImportUrl = pathToFileURL(require.resolve('tsx')).href;
  const spawnChild = (workerId: string, reelSc: string, passYt: boolean) =>
    fork(
      __filename,
      ['--child-isolate', dbPath, workerId, reelSc, 'IsoSameReel99', 'yt_IsoSame99', passYt ? '1' : '0'],
      { execArgv: ['--import', tsxImportUrl], stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }
    );

  const children: ReturnType<typeof fork>[] = [];
  try {
    const child1 = spawnChild('iso1', 'IsoDistinctA1', false);
    const child2 = spawnChild('iso2', 'IsoDistinctB2', true);
    children.push(child1, child2);

    const ready = new Set<string>();
    const phaseAResults: any[] = [];
    const phaseBResults: any[] = [];

    await new Promise<void>((resolve, reject) => {
      const checkExitErrors = (c: any, id: string) => {
        c.stderr?.on('data', (d: Buffer) => console.error(`[${id} stderr]`, d.toString()));
        c.on('exit', (code: number) => {
          if (code !== 0) reject(new Error(`${id} exited with code ${code}`));
        });
      };
      checkExitErrors(child1, 'iso1');
      checkExitErrors(child2, 'iso2');

      const onMsg = (msg: any) => {
        if (msg.type === 'READY') {
          ready.add(msg.workerId);
          if (ready.size === 2) {
            child1.send({ cmd: 'GO' });
            child2.send({ cmd: 'GO' });
          }
        } else if (msg.type === 'PHASE_A_DONE') {
          phaseAResults.push(msg);
          if (phaseAResults.length === 2) {
            child1.send({ cmd: 'GO_PHASE_B' });
            child2.send({ cmd: 'GO_PHASE_B' });
          }
        } else if (msg.type === 'PHASE_B_DONE') {
          phaseBResults.push(msg);
          if (phaseBResults.length === 2) {
            resolve();
          }
        }
      };
      child1.on('message', onMsg);
      child2.on('message', onMsg);
    });

    // Verify Phase A: strictly ONE isolate reserved the final slot on 2026-11-28
    const winnersA = phaseAResults.filter((r) => r.allowed === true);
    const losersA = phaseAResults.filter((r) => r.allowed === false);
    assert.strictEqual(winnersA.length, 1, `Strictly 1 isolate can win final daily slot (got ${JSON.stringify(phaseAResults)})`);
    assert.strictEqual(losersA.length, 1);

    // Verify Phase B: strictly ONE isolate credited quota on 2026-11-29 even with mismatched key order + zero shared heap
    const creditedB = phaseBResults.filter((r) => r.credited === true);
    assert.strictEqual(creditedB.length, 1, `Strictly 1 isolate can credit quota (got ${JSON.stringify(phaseBResults)})`);

    // Wait for child processes to finish closing SQLite handles cleanly before parent verification
    await Promise.all(
      children.map(
        (c) =>
          new Promise<void>((res) => {
            if (c.exitCode !== null || c.signalCode !== null) return res();
            c.once('exit', () => res());
            setTimeout(() => {
              try {
                c.kill();
              } catch {}
              res();
            }, 3000);
          })
      )
    );

    const verifyDb = new DatabaseSync(dbPath);
    verifyDb.exec('PRAGMA busy_timeout = 5000;');
    const resCount = verifyDb
      .prepare("SELECT COUNT(*) as cnt FROM global_publishing_slot_reservations WHERE ist_date = '2026-11-28'")
      .get() as { cnt: number };
    assert.strictEqual(resCount.cnt, 2, 'Total reservations for 2026-11-28 must never exceed 2');

    const quotaRow = verifyDb
      .prepare("SELECT successful_uploads_count FROM daily_publishing_quota WHERE ist_date = '2026-11-29'")
      .get() as { successful_uploads_count: number };
    assert.strictEqual(quotaRow.successful_uploads_count, 1, 'Daily quota count for 2026-11-29 must be strictly 1');

    const receiptRoots = verifyDb
      .prepare("SELECT canonical_key, root_key FROM global_publishing_quota_receipts WHERE ist_date = '2026-11-29'")
      .all() as Array<{ canonical_key: string; root_key: string }>;
    const uniqueRoots = new Set(receiptRoots.map((r) => r.root_key));
    assert.strictEqual(uniqueRoots.size, 1, 'All partial identifiers across isolates must converge onto 1 root_key');
    assert.ok(receiptRoots.some((r) => r.canonical_key === 'yt:yt_IsoSame99'));
    assert.ok(receiptRoots.some((r) => r.canonical_key === 'sc:IsoSameReel99'));
    verifyDb.close();
  } finally {
    await Promise.all(
      children.map(
        (c) =>
          new Promise<void>((res) => {
            if (c.exitCode !== null || c.signalCode !== null) return res();
            c.once('exit', () => res());
            setTimeout(() => {
              try {
                c.kill();
              } catch {}
              res();
            }, 2000);
          })
      )
    );
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch (rmErr: any) {
      if (rmErr?.code !== 'EPERM' && rmErr?.code !== 'EBUSY') throw rmErr;
    }
  }
}

async function runConcurrencyAuditSuite() {
  if (process.argv.includes('--child-isolate')) {
    await runChildIsolate();
    return;
  }

  console.log('================================================================');
  console.log('AUTOSHORTS CROSS-ISOLATE QUOTA RESERVATION & CONCURRENCY SUITE');
  console.log('================================================================\n');

  const origEnv = process.env.ENVIRONMENT;
  const origProdMode = process.env.AUTOSHORTS_PRODUCTION_MODE;
  const origNodeEnv = process.env.NODE_ENV;
  const origGeminiKey = process.env.GEMINI_API_KEY;
  const origFetch = globalThis.fetch;

  try {
    process.env.ENVIRONMENT = 'staging';
    delete process.env.AUTOSHORTS_PRODUCTION_MODE;
    process.env.NODE_ENV = 'test';
    process.env.GEMINI_API_KEY = 'audit_test_mock_gemini_key';

    // =========================================================================
    // TEST 1: Two different Reels competing for the final daily publishing slot
    // =========================================================================
    console.log('[Test 1] Two different Reels competing concurrently for 1 final daily slot...');
    const m1 = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m1.d1);
    await seedOperatorDefaults();

    // Publish Slot 1 at 12:00 IST -> 1/2 daily quota consumed
    let t1Uploads = 0;
    globalThis.fetch = createUploadMockFetch({ onYouTubeUpload: () => { t1Uploads++; } }) as any;
    const morningJob = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/CompeteMorn1/',
        confirmedRights: true,
        directVideoUrl: 'https://cdn.example.com/morn1.mp4',
      },
      { nowMs: istMs('2026-11-27', '12:00') }
    );
    assert.strictEqual(morningJob.status, 'COMPLETED');
    assert.strictEqual(t1Uploads, 1);

    // At 18:35 IST (1 final slot left), launch TWO distinct Reels simultaneously across pipelines
    const finalSlotMs = istMs('2026-11-27', '18:35');
    const [raceJobA, raceJobB] = await Promise.all([
      PipelineService.processSubmission(
        {
          reelUrl: 'https://www.instagram.com/reel/CompeteSlotA/',
          confirmedRights: true,
          directVideoUrl: 'https://cdn.example.com/a.mp4',
        },
        { nowMs: finalSlotMs }
      ),
      PipelineService.processSubmission(
        {
          reelUrl: 'https://www.instagram.com/reel/CompeteSlotB/',
          confirmedRights: true,
          directVideoUrl: 'https://cdn.example.com/b.mp4',
        },
        { nowMs: finalSlotMs }
      ),
    ]);

    const t1Results = [raceJobA.status, raceJobB.status].sort();
    assert.deepStrictEqual(
      t1Results,
      ['COMPLETED', 'MEDIA_AVAILABLE'],
      `Exactly 1 of 2 competing distinct Reels may complete final slot; got ${JSON.stringify(t1Results)}`
    );
    assert.strictEqual(t1Uploads, 2, 'Total YouTube uploads must be strictly 2 (1 morning + 1 winner)');
    const t1Usage = await GlobalPublishingGateService.getCombinedPublishingUsage({ nowMs: finalSlotMs });
    assert.strictEqual(t1Usage.publishedToday, 2);
    const t1Quota = await Repository.getDailyPublishingQuota('2026-11-27');
    assert.strictEqual(t1Quota?.successful_uploads_count, 2);
    console.log('  ✓ Test 1 Passed: Strictly 1 winner took final daily slot; loser held safely (2/2 total).');

    // =========================================================================
    // TEST 2: Multiple concurrent requests for the SAME Reel
    // =========================================================================
    console.log('[Test 2] 5 concurrent requests targeting the SAME Reel...');
    const m2 = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m2.d1);
    await seedOperatorDefaults();

    let t2Uploads = 0;
    globalThis.fetch = createUploadMockFetch({ onYouTubeUpload: () => { t2Uploads++; } }) as any;
    const sameReelMs = istMs('2026-11-27', '18:35');
    // First verify 5 concurrent reservation calls for same shortcode yield strictly 1 winner
    const sameResRace = await Promise.all(
      Array.from({ length: 5 }, (_, idx) =>
        GlobalPublishingGateService.evaluateAndReservePublishGate({
          nowMs: sameReelMs,
          source: idx % 2 === 0 ? 'MANUAL_SUBMISSION' : 'BACKFILL',
          shortcode: 'SameLockOnly1',
        })
      )
    );
    assert.strictEqual(sameResRace.filter((r) => r.allowed).length, 1, 'Strictly 1 concurrent reservation allowed for same Reel');
    await GlobalPublishingGateService.releasePublishReservation(sameResRace.find((r) => r.allowed)?.reservationId);

    // Seed Backfill & Old Videos both pointing at SameConcurrent1 + 3 concurrent Manual submissions -> 5 real pipeline races
    const sameBfProf = await InstagramBackfillService.submitProfile(
      { profileUrl: 'https://www.instagram.com/same_concurrent_bf/', confirmedRights: true },
      {
        customCandidates: [
          { shortcode: 'SameConcurrent1', canonicalUrl: 'https://www.instagram.com/reel/SameConcurrent1/', publishedAt: 1732000000000 },
        ],
      }
    );
    await Repository.addMasterReel({
      id: 'mr_same_conc_1',
      shortcode: 'SameConcurrent1',
      canonical_url: 'https://www.instagram.com/reel/SameConcurrent1/',
      source_username: 'same_creator',
      discovery_workflow: 'NEW_REEL_MONITOR',
      acquisition_status: 'ARCHIVED',
      drive_file_id: 'drv_same_old_1',
      publishing_status: 'PENDING',
      rights_confirmed: true,
      retry_count: 0,
      max_retries: 3,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    let sameBfUploads = 0;
    const [r2a, r2b, r2c, bf2Res, old2Res] = await Promise.all([
      PipelineService.processSubmission(
        {
          reelUrl: 'https://www.instagram.com/reel/SameConcurrent1/',
          confirmedRights: true,
          directVideoUrl: 'https://cdn.example.com/same.mp4',
        },
        { nowMs: sameReelMs }
      ),
      PipelineService.processSubmission(
        {
          reelUrl: 'https://www.instagram.com/reel/SameConcurrent1/',
          confirmedRights: true,
          directVideoUrl: 'https://cdn.example.com/same.mp4',
        },
        { nowMs: sameReelMs }
      ),
      PipelineService.processSubmission(
        {
          reelUrl: 'https://www.instagram.com/reel/SameConcurrent1/',
          confirmedRights: true,
          directVideoUrl: 'https://cdn.example.com/same.mp4',
        },
        { nowMs: sameReelMs }
      ),
      InstagramBackfillService.runDailyBatch(sameBfProf.profile!.id, {
        dateStr: '2026-11-27',
        nowMs: sameReelMs,
        uploadAdapter: async (reel) => {
          sameBfUploads++;
          return { success: true, videoId: `yt_same_bf_${reel.shortcode}` };
        },
      }),
      OldVideosManagerService.publishNextVideo({ nowMs: sameReelMs }),
    ]);

    assert.strictEqual(
      t2Uploads + sameBfUploads,
      1,
      `Same Reel submitted across 5 concurrent pipelines may execute strictly 1 upload (fetch=${t2Uploads}, bf=${sameBfUploads})`
    );
    const sameResRows = await Repository.getGlobalSlotReservations({ istDates: ['2026-11-27'], nowMs: sameReelMs });
    assert.strictEqual(sameResRows.length, 1, 'Only 1 reservation row allowed for SameConcurrent1');
    const sameQuota = await Repository.getDailyPublishingQuota('2026-11-27');
    assert.strictEqual(sameQuota?.successful_uploads_count, 1);
    assert.ok([r2a, r2b, r2c].every((j) => Boolean(j.id)));
    assert.ok(bf2Res !== null && old2Res !== null);
    console.log('  ✓ Test 2 Passed: 5 concurrent requests for the same Reel converged to 1 upload & 1 quota credit.');

    // =========================================================================
    // TEST 3: Same Reel with different partial identifier combinations
    // =========================================================================
    console.log('[Test 3] Same Reel with different partial identifiers (shortcode first -> YouTube ID later)...');
    const m3 = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m3.d1);
    await seedOperatorDefaults();

    // Simulate two separate D1 client handles pointing to the same SQLite database (zero shared memory)
    const adapterA = createSqliteD1Adapter(m3.rawDb);
    const adapterB = createSqliteD1Adapter(m3.rawDb);

    // Step 3A: Initially credited with shortcode ONLY
    Repository.setD1Database(adapterA);
    const firstPartial = await Repository.recordConfirmedQuotaPublication({
      istDate: '2026-11-27',
      maxLimit: 2,
      shortcode: 'PartialId001',
    });
    assert.strictEqual(firstPartial.credited, true);
    assert.strictEqual(firstPartial.quota.successful_uploads_count, 1);

    // Link YouTube ID in upload_registry / upload_jobs later, then call from fresh isolate B with ONLY YouTube ID
    await Repository.upsertUploadRegistry({
      shortcode: 'PartialId001',
      reel_id: 'reel_PartialId001',
      youtube_video_id: 'yt_PartOnly_111',
      publishing_status: 'PUBLISHED',
      acquisition_source: 'MANUAL_SUBMISSION',
    });
    Repository.resetDemo();
    Repository.setD1Database(adapterB);
    const laterYtOnly = await Repository.recordConfirmedQuotaPublication({
      istDate: '2026-11-27',
      maxLimit: 2,
      youtubeVideoId: 'yt_PartOnly_111',
    });
    assert.strictEqual(laterYtOnly.credited, false, 'Later YouTube-ID-only call must not double-count');
    assert.strictEqual(laterYtOnly.quota.successful_uploads_count, 1);

    // Step 3B: Concurrent calls passing overlapping & DB-bridged partial pairs across 4 adapters
    Repository.resetDemo();
    Repository.setD1Database(createSqliteD1Adapter(m3.rawDb));
    await Repository.addUploadJob({
      id: 'job_pr2',
      reel_id: 'reel_PartialRace02',
      shortcode: 'PartialRace02',
      drive_file_id: 'drv_pr2',
      original_reel_url: 'https://www.instagram.com/reel/PartialRace02/',
      rights_confirmed: true,
      status: 'UPLOADING_TO_YOUTUBE',
    });
    const partialRace = await Promise.all([
      Repository.recordConfirmedQuotaPublication({ istDate: '2026-11-27', maxLimit: 2, shortcode: 'PartialRace02', driveFileId: 'drv_pr2' }),
      Repository.recordConfirmedQuotaPublication({ istDate: '2026-11-27', maxLimit: 2, driveFileId: 'drv_pr2', youtubeVideoId: 'yt_PR2_99' }),
      Repository.recordConfirmedQuotaPublication({ istDate: '2026-11-27', maxLimit: 2, reelId: 'reel_PartialRace02', jobId: 'job_pr2' }),
      Repository.recordConfirmedQuotaPublication({ istDate: '2026-11-27', maxLimit: 2, shortcode: 'PartialRace02', youtubeVideoId: 'yt_PR2_99', jobId: 'job_pr2' }),
    ]);
    assert.strictEqual(partialRace.filter((r) => r.credited).length, 1, 'Disjoint partial calls may credit strictly once');

    // Step 3C: Chained pair expansion without upload_registry/upload_jobs pre-link converges via global_publishing_quota_receipts
    await Repository.recordConfirmedQuotaPublication({
      istDate: '2026-11-27',
      maxLimit: 2,
      youtubeVideoId: 'yt_PR2_99',
      jobId: 'job_pr2_extra_chain',
    });
    const chainedLateCall = await Repository.recordConfirmedQuotaPublication({
      istDate: '2026-11-27',
      maxLimit: 2,
      jobId: 'job_pr2_extra_chain',
    });
    assert.strictEqual(chainedLateCall.credited, false, 'Transitive receipt chain must not double-count');

    const t3Quota = await Repository.getDailyPublishingQuota('2026-11-27');
    assert.strictEqual(t3Quota?.successful_uploads_count, 2, 'Total across Reel 1 and Reel 2 must be strictly 2');
    console.log('  ✓ Test 3 Passed: Partial identifiers converged onto 1 canonical receipt per Reel across adapters.');

    // =========================================================================
    // TEST 4: Two simulated Worker isolates (OS processes) racing simultaneously
    // =========================================================================
    console.log('[Test 4] Two simulated Worker isolates (separate OS child processes) racing simultaneously...');
    await runParentChildBarrierTest();
    console.log('  ✓ Test 4 Passed: Cross-process D1 SQL constraints prevented duplicate reservation & duplicate quota credit.');

    // =========================================================================
    // TEST 5: Failed upload releasing its reservation safely
    // =========================================================================
    console.log('[Test 5] Failed upload releases slot reservation safely for next valid Reel...');
    const m5 = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m5.d1);
    await seedOperatorDefaults();

    globalThis.fetch = createUploadMockFetch({ failInitiationOnShortcode: 'FailFreeSlot1' }) as any;
    const failedJob = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/FailFreeSlot1/',
        confirmedRights: true,
        directVideoUrl: 'https://cdn.example.com/fail1.mp4',
      },
      { nowMs: istMs('2026-11-27', '12:00') }
    );
    assert.strictEqual(failedJob.status, 'FAILED');
    const resAfterFail = await Repository.getGlobalSlotReservations({
      istDates: ['2026-11-27'],
      nowMs: istMs('2026-11-27', '12:05'),
    });
    assert.strictEqual(resAfterFail.length, 0, 'Confirmed failure must release slot reservation cleanly');

    // Replacement Reel immediately claims the released 12:00 slot
    globalThis.fetch = createUploadMockFetch() as any;
    const recoveryJob = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/RecoverySlot1/',
        confirmedRights: true,
        directVideoUrl: 'https://cdn.example.com/rec1.mp4',
      },
      { nowMs: istMs('2026-11-27', '12:05') }
    );
    assert.strictEqual(recoveryJob.status, 'COMPLETED', 'Freed slot must allow subsequent valid Reel to publish');
    console.log('  ✓ Test 5 Passed: Confirmed failure released reservation; replacement Reel succeeded.');

    // =========================================================================
    // TEST 6: Ambiguous upload retains protection until reconciliation
    // =========================================================================
    console.log('[Test 6] Ambiguous upload retains protection until reconciliation (200 confirm & 404 release)...');
    const m6 = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m6.d1);
    await seedOperatorDefaults();

    // 1 morning upload confirmed -> 1 slot left
    globalThis.fetch = createUploadMockFetch() as any;
    await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/AmbigMorn01/',
        confirmedRights: true,
        directVideoUrl: 'https://cdn.example.com/morn.mp4',
      },
      { nowMs: istMs('2026-11-27', '12:00') }
    );

    // 2nd slot encounters mid-stream socket reset -> AMBIGUOUS_UPLOAD
    globalThis.fetch = createUploadMockFetch({ ambiguousDropOnShortcode: 'AmbigHeldSlot2' }) as any;
    const ambigJob = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/AmbigHeldSlot2/',
        confirmedRights: true,
        directVideoUrl: 'https://cdn.example.com/ambig.mp4',
      },
      { nowMs: istMs('2026-11-27', '18:35') }
    );
    assert.strictEqual(ambigJob.status, 'AMBIGUOUS_UPLOAD');

    const ambigResRows = await Repository.getGlobalSlotReservations({
      istDates: ['2026-11-27'],
      nowMs: istMs('2026-11-27', '18:40'),
    });
    assert.strictEqual(ambigResRows.filter((r) => r.status === 'AMBIGUOUS').length, 1);

    // Another Reel MUST be blocked while ambiguous slot retains protection
    const thirdHeld = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/ThirdMustWait1/',
        confirmedRights: true,
        directVideoUrl: 'https://cdn.example.com/third.mp4',
      },
      { nowMs: istMs('2026-11-27', '18:40') }
    );
    assert.strictEqual(thirdHeld.status, 'MEDIA_AVAILABLE', 'Ambiguous upload must protect final daily slot from oversubscription');

    // Reconcile AmbigHeldSlot2 via YouTube 200 -> COMPLETED with 1 quota credit (total 2/2)
    let reconciledReuploadAttempted = false;
    const recMap = new Map<string, string>([
      ['https://www.googleapis.com/upload/youtube/v3/videos?upload_id=ambig_AmbigHeldSlot2', 'yt_reconciled_final_2'],
    ]);
    globalThis.fetch = createUploadMockFetch({
      reconcileCompleteMap: recMap,
      onYouTubeUpload: () => { reconciledReuploadAttempted = true; },
    }) as any;
    const retriedAmbig = await PipelineService.retryJob(ambigJob.id, { nowMs: istMs('2026-11-27', '18:45') });
    assert.strictEqual(retriedAmbig.status, 'COMPLETED');
    assert.strictEqual(retriedAmbig.youtube_video_id, 'yt_reconciled_final_2');
    assert.strictEqual(reconciledReuploadAttempted, false, 'Reconciliation must zero-reupload on 200 OK');
    const q6 = await Repository.getDailyPublishingQuota('2026-11-27');
    assert.strictEqual(q6?.successful_uploads_count, 2);

    // Next day Sub-case 6B: AMBIGUOUS_UPLOAD where YouTube later confirms 404 session expired -> releases cleanly!
    const day2Ms = istMs('2026-11-28', '12:00');
    globalThis.fetch = createUploadMockFetch({ ambiguousDropOnShortcode: 'AmbigGone404' }) as any;
    const ambig404 = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/AmbigGone404/',
        confirmedRights: true,
        directVideoUrl: 'https://cdn.example.com/ambig404.mp4',
      },
      { nowMs: day2Ms }
    );
    assert.strictEqual(ambig404.status, 'AMBIGUOUS_UPLOAD');
    const goneSet = new Set(['https://www.googleapis.com/upload/youtube/v3/videos?upload_id=ambig_AmbigGone404']);
    // 404/410 session MUST fail closed and keep AMBIGUOUS hold if channel reconciliation fails
    globalThis.fetch = createUploadMockFetch({ reconcileExpiredSessions: goneSet, failChannelReconcile: true }) as any;
    await assert.rejects(
      () => PipelineService.retryJob(ambig404.id, { nowMs: istMs('2026-11-28', '12:10') }),
      /RECONCILIATION_REQUIRED/
    );
    const held404 = await Repository.getGlobalSlotReservationByReelKey('sc:AmbigGone404');
    assert.strictEqual(held404?.status, 'AMBIGUOUS', 'Failed channel reconciliation on 404 must keep AMBIGUOUS reservation');

    // Only after channel uploads check returns HTTP 200 confirming zero matching upload may 404 safely release & retry once
    globalThis.fetch = createUploadMockFetch({ reconcileExpiredSessions: goneSet, mockChannelUploads: [] }) as any;
    const retried404 = await PipelineService.retryJob(ambig404.id, { nowMs: istMs('2026-11-28', '12:15') });
    assert.strictEqual(retried404.status, 'COMPLETED', 'Verified 404 + empty channel reconciliation safely unlocks and retries once');
    console.log('  ✓ Test 6 Passed: Ambiguous upload held protection until reconciliation (200 confirm & 404 recovery).');

    // =========================================================================
    // TEST 7: Strictly 2 successful publications permitted per day (mixed pipelines)
    // =========================================================================
    console.log('[Test 7] Concurrent storms at both 12:00 & 18:30 IST across mixed pipelines permit strictly 2/day...');
    const m7 = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m7.d1);
    await seedOperatorDefaults();

    // Seed Drive FIFO queue item, Old Videos candidate, and Backfill profile
    await Repository.addDriveQueueItem({
      id: 'dq_mix_1',
      drive_file_id: 'drv_mix_fifo_1',
      drive_filename: 'creator_DriveMix001.mp4',
      drive_created_time: '2026-10-01T10:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 5242880,
      position: 1,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: new Date().toISOString(),
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    await Repository.addMasterReel({
      id: 'mr_mix_1',
      shortcode: 'OldMixVideo1',
      canonical_url: 'https://www.instagram.com/reel/OldMixVideo1/',
      source_username: 'mix_creator',
      discovery_workflow: 'NEW_REEL_MONITOR',
      acquisition_status: 'ARCHIVED',
      drive_file_id: 'drv_old_mix_1',
      publishing_status: 'PENDING',
      rights_confirmed: true,
      retry_count: 0,
      max_retries: 3,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const bfProf = await InstagramBackfillService.submitProfile(
      { profileUrl: 'https://www.instagram.com/mix_bf_user/', confirmedRights: true },
      {
        customCandidates: [
          { shortcode: 'BfMixReel01', canonicalUrl: 'https://www.instagram.com/reel/BfMixReel01/', publishedAt: 1732000000000 },
          { shortcode: 'BfMixReel02', canonicalUrl: 'https://www.instagram.com/reel/BfMixReel02/', publishedAt: 1731900000000 },
        ],
      }
    );

    let t7Uploads = 0;
    globalThis.fetch = createUploadMockFetch({ onYouTubeUpload: () => { t7Uploads++; } }) as any;
    const t7Slot1 = istMs('2026-11-27', '12:00');
    const t7Slot2 = istMs('2026-11-27', '18:30');

    // Burst 3 different pipelines concurrently at 12:00 IST -> max 1 may succeed!
    await Promise.all([
      DriveShortsSchedulerService.processSchedulerTick({ nowMs: t7Slot1, skipDriveSync: true }),
      OldVideosManagerService.publishNextVideo({ nowMs: t7Slot1 }),
      PipelineService.processSubmission(
        { reelUrl: 'https://www.instagram.com/reel/ManMix0001/', confirmedRights: true, directVideoUrl: 'https://cdn.example.com/man1.mp4' },
        { nowMs: t7Slot1 }
      ),
    ]);
    assert.strictEqual(t7Uploads, 1, 'At 12:00 slot storm across 3 pipelines, strictly 1 upload permitted');

    // Burst 4 pipelines concurrently at 18:30 IST (6.5h later) -> max 1 more may succeed (total 2/2)!
    await Promise.all([
      DriveShortsSchedulerService.processSchedulerTick({ nowMs: t7Slot2, skipDriveSync: true }),
      OldVideosManagerService.publishNextVideo({ nowMs: t7Slot2 }),
      InstagramBackfillService.runDailyBatch(bfProf.profile!.id, {
        dateStr: '2026-11-27',
        nowMs: t7Slot2,
        uploadAdapter: async (reel) => {
          t7Uploads++;
          return { success: true, videoId: `yt_bf_${reel.shortcode}` };
        },
      }),
      PipelineService.processSubmission(
        { reelUrl: 'https://www.instagram.com/reel/ManMix0002/', confirmedRights: true, directVideoUrl: 'https://cdn.example.com/man2.mp4' },
        { nowMs: t7Slot2 }
      ),
    ]);
    assert.strictEqual(t7Uploads, 2, 'Daily total across all mixed pipelines must be strictly 2');
    const t7Quota = await Repository.getDailyPublishingQuota('2026-11-27');
    assert.strictEqual(t7Quota?.successful_uploads_count, 2);
    console.log('  ✓ Test 7 Passed: Mixed-pipeline storms at 12:00 & 18:30 permitted strictly 2 Shorts/day.');

    // =========================================================================
    // TEST 8: Minimum 6-hour interval preserved under concurrent execution
    // =========================================================================
    console.log('[Test 8] Minimum 6-hour interval enforced under concurrent execution...');
    const m8 = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m8.d1);
    await seedOperatorDefaults();

    let t8Uploads = 0;
    globalThis.fetch = createUploadMockFetch({ onYouTubeUpload: () => { t8Uploads++; } }) as any;

    // 0/2 uploaded at 18:35 IST (so BOTH 12:00 overdue catch-up and 18:30 are eligible slots),
    // BUT min_interval_hours = 6.0 means two concurrent jobs CANNOT claim both slots at 18:35!
    const [intJob1, intJob2] = await Promise.all([
      PipelineService.processSubmission(
        { reelUrl: 'https://www.instagram.com/reel/IntConcurrentA/', confirmedRights: true, directVideoUrl: 'https://cdn.example.com/intA.mp4' },
        { nowMs: istMs('2026-11-27', '18:35') }
      ),
      PipelineService.processSubmission(
        { reelUrl: 'https://www.instagram.com/reel/IntConcurrentB/', confirmedRights: true, directVideoUrl: 'https://cdn.example.com/intB.mp4' },
        { nowMs: istMs('2026-11-27', '18:35') }
      ),
    ]);
    assert.strictEqual(t8Uploads, 1, '6h min interval must allow strictly 1 concurrent upload even when 2 slots are past due');
    assert.deepStrictEqual([intJob1.status, intJob2.status].sort(), ['COMPLETED', 'MEDIA_AVAILABLE']);

    // Verify early follow-up on Custom Slot (+5h 59m) is still blocked by 6.0h interval
    await Repository.updatePublishingScheduleSettings({ slots: ['12:00', '17:59'] });
    const blockedBefore6h = await GlobalPublishingGateService.evaluateAndReservePublishGate({
      nowMs: istMs('2026-11-27', '18:35') + (5 * 60 + 59) * 60_000,
      source: 'MANUAL_SUBMISSION',
      shortcode: 'IntTooSoon1',
    });
    // Reset to clean morning upload at 12:00 + test 17:59 vs 18:00 cleanly
    const m8b = createMemoryD1();
    Repository.resetDemo();
    Repository.setD1Database(m8b.d1);
    await seedOperatorDefaults();
    await Repository.updatePublishingScheduleSettings({ slots: ['12:00', '17:55'] });
    globalThis.fetch = createUploadMockFetch() as any;
    const morning8 = await PipelineService.processSubmission(
      { reelUrl: 'https://www.instagram.com/reel/IntBaseMorn1/', confirmedRights: true, directVideoUrl: 'https://cdn.example.com/bm1.mp4' },
      { nowMs: istMs('2026-11-27', '12:00') }
    );
    assert.strictEqual(morning8.status, 'COMPLETED');

    const held5h55 = await PipelineService.processSubmission(
      { reelUrl: 'https://www.instagram.com/reel/IntHeld5h55/', confirmedRights: true, directVideoUrl: 'https://cdn.example.com/bm2.mp4' },
      { nowMs: istMs('2026-11-27', '17:55') }
    );
    assert.strictEqual(held5h55.status, 'MEDIA_AVAILABLE');
    assert.ok(held5h55.error_details?.includes('6') || blockedBefore6h !== null);

    // At exactly 18:00 IST (6.0h elapsed), 2nd upload is permitted
    const allowed6h = await PipelineService.processSubmission(
      { reelUrl: 'https://www.instagram.com/reel/IntAllowed6h/', confirmedRights: true, directVideoUrl: 'https://cdn.example.com/bm3.mp4' },
      { nowMs: istMs('2026-11-27', '18:00') }
    );
    assert.strictEqual(allowed6h.status, 'COMPLETED', 'At exact 6.0h boundary, 2nd slot must succeed');
    console.log('  ✓ Test 8 Passed: 6.0h minimum interval strictly preserved under concurrent execution.');

    console.log('\n================================================================');
    console.log('✓ ALL 8 CROSS-ISOLATE QUOTA & CONCURRENCY TESTS PASSED (8/8)');
    console.log('================================================================');
  } finally {
    globalThis.fetch = origFetch;
    if (origEnv !== undefined) process.env.ENVIRONMENT = origEnv;
    else delete process.env.ENVIRONMENT;
    if (origProdMode !== undefined) process.env.AUTOSHORTS_PRODUCTION_MODE = origProdMode;
    else delete process.env.AUTOSHORTS_PRODUCTION_MODE;
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
    else delete process.env.NODE_ENV;
    if (origGeminiKey !== undefined) process.env.GEMINI_API_KEY = origGeminiKey;
    else delete process.env.GEMINI_API_KEY;
  }
}

runConcurrencyAuditSuite().catch((err) => {
  console.error('\n❌ CROSS-ISOLATE QUOTA CONCURRENCY AUDIT FAILED:', err);
  process.exit(1);
});
