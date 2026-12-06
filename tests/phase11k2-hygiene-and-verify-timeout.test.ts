/**
 * tests/phase11k2-hygiene-and-verify-timeout.test.ts
 *
 * Verifies Phase 11K.2A:
 * 1. `scripts/clean.js` purges build dirs and temporary media fixtures while preserving
 *    Git-tracked fixtures such as `tests/fixtures/apify_dataset_sample.json`.
 * 2. Root `.gitattributes` locks `*.sql` / `db/migrations/*.sql` to LF and migration files have no CRLF.
 * 3. `YouTubeService.getVideoDetails` attaches `AbortSignal` timeouts to both primary and fallback fetches.
 * 4. `inspectMp4TracksFromUrl` honors remaining deadline budgets cleanly.
 * 5. `PipelineService.verifyPublishedUpload` enforces its overall timeout budget and coalesces
 *    overlapping concurrent calls for the same job ID without weakening verification truth.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { Repository } from '../src/server/db/repository';
import { PipelineService } from '../src/server/services/pipelineService';
import { YouTubeService } from '../src/server/services/youtubeService';
import { inspectMp4TracksFromUrl } from '../src/server/media/mp4Inspector';

const require = createRequire(import.meta.url);
const { cleanWorkspace, cleanTemporaryFixtureArtifacts } = require('../scripts/clean.js');

function buildMinimalFtypMoovMp4(): Uint8Array {
  // Minimal valid ISO BMFF box sequence: ftyp + mvhd + 1 video trak (vide) + 1 audio trak (soun)
  const strBytes = (s: string) => Buffer.from(s, 'ascii');
  const box = (type: string, payload: Buffer): Buffer => {
    const b = Buffer.alloc(8 + payload.length);
    b.writeUInt32BE(b.length, 0);
    strBytes(type).copy(b, 4);
    payload.copy(b, 8);
    return b;
  };
  const fullBox = (type: string, version: number, flags: number, payload: Buffer): Buffer => {
    const hdr = Buffer.alloc(4 + payload.length);
    hdr.writeUInt8(version, 0);
    hdr.writeUIntBE(flags, 1, 3);
    payload.copy(hdr, 4);
    return box(type, hdr);
  };

  const ftyp = box('ftyp', Buffer.concat([strBytes('isom'), Buffer.alloc(4), strBytes('isom')]));

  // mvhd v0 (timescale=1000, duration=5000 -> 5s)
  const mvhdBody = Buffer.alloc(96);
  mvhdBody.writeUInt32BE(1000, 8);
  mvhdBody.writeUInt32BE(5000, 12);
  const mvhd = fullBox('mvhd', 0, 0, mvhdBody);

  // tkhd v0 (width 720, height 1280 fixed 16.16)
  const makeTrak = (trackId: number, handler: string, codecFourCc: string, width = 0, height = 0) => {
    const tkhdBody = Buffer.alloc(80);
    tkhdBody.writeUInt32BE(trackId, 8);
    tkhdBody.writeUInt32BE(width << 16, 72);
    tkhdBody.writeUInt32BE(height << 16, 76);
    const tkhd = fullBox('tkhd', 0, 1, tkhdBody);

    const hdlrBody = Buffer.alloc(20);
    strBytes(handler).copy(hdlrBody, 4);
    const hdlr = fullBox('hdlr', 0, 0, hdlrBody);

    const stsdEntry = Buffer.alloc(8);
    stsdEntry.writeUInt32BE(8, 0);
    strBytes(codecFourCc).copy(stsdEntry, 4);
    const stsdCount = Buffer.alloc(4);
    stsdCount.writeUInt32BE(1, 0);
    const stsd = fullBox('stsd', 0, 0, Buffer.concat([stsdCount, stsdEntry]));
    const stbl = box('stbl', stsd);
    const minf = box('minf', stbl);
    const mdia = box('mdia', Buffer.concat([hdlr, minf]));
    return box('trak', Buffer.concat([tkhd, mdia]));
  };

  const videTrak = makeTrak(1, 'vide', 'avc1', 720, 1280);
  const sounTrak = makeTrak(2, 'soun', 'mp4a');
  const moov = box('moov', Buffer.concat([mvhd, videTrak, sounTrak]));

  return new Uint8Array(Buffer.concat([ftyp, moov]));
}

function makeAbortAwareDelayFetch(delayMs: number, responseFactory: (url: string, init?: RequestInit) => Response): typeof fetch {
  return ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return new Promise((resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason || new DOMException('Aborted', 'AbortError'));
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal?.reason || new DOMException('Aborted', 'AbortError'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve(responseFactory(url, init));
      }, delayMs);
    });
  }) as typeof fetch;
}

async function runTests() {
  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11K.2A — HYGIENE & VERIFY TIMEOUT TEST SUITE');
  console.log('================================================================');

  // 1. Clean script preserves tracked fixtures while purging temporary media files
  console.log('\n[1] Clean Script Preservation Test...');
  {
    const rootDir = path.join(__dirname, '..');
    const trackedSamplePath = path.join(rootDir, 'tests', 'fixtures', 'apify_dataset_sample.json');
    assert.strictEqual(fs.existsSync(trackedSamplePath), true, 'Tracked apify_dataset_sample.json must exist');

    // Test isolated workspace cleaning (including .next, .open-next, temp media in tests/fixtures)
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'autoshorts-clean-test-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, '.next'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, '.next', 'dummy.txt'), 'cache');
      fs.mkdirSync(path.join(tmpRoot, '.open-next'), { recursive: true });
      fs.mkdirSync(path.join(tmpRoot, 'tests', 'fixtures'), { recursive: true });
      fs.copyFileSync(trackedSamplePath, path.join(tmpRoot, 'tests', 'fixtures', 'apify_dataset_sample.json'));
      fs.writeFileSync(path.join(tmpRoot, 'tests', 'fixtures', 'dummy_temp.mp4'), 'video');
      fs.writeFileSync(path.join(tmpRoot, 'tests', 'fixtures', 'dummy_temp.tmp'), 'tmp');

      cleanWorkspace(tmpRoot);

      assert.strictEqual(fs.existsSync(path.join(tmpRoot, '.next')), false, '.next should be purged');
      assert.strictEqual(fs.existsSync(path.join(tmpRoot, '.open-next')), false, '.open-next should be purged');
      assert.strictEqual(fs.existsSync(path.join(tmpRoot, 'tests', 'fixtures', 'dummy_temp.mp4')), false, 'temp .mp4 should be purged');
      assert.strictEqual(fs.existsSync(path.join(tmpRoot, 'tests', 'fixtures', 'dummy_temp.tmp')), false, 'temp .tmp should be purged');
      assert.strictEqual(
        fs.existsSync(path.join(tmpRoot, 'tests', 'fixtures', 'apify_dataset_sample.json')),
        true,
        'Tracked apify_dataset_sample.json must survive cleanWorkspace()'
      );

      // Verify selective cleanup directly in repo tests/fixtures with immediate finally guard
      const tempRepoArtifact = path.join(rootDir, 'tests', 'fixtures', '__phase11k2_temp.tmp');
      fs.writeFileSync(tempRepoArtifact, 'temp');
      try {
        const removed = cleanTemporaryFixtureArtifacts(path.join(rootDir, 'tests', 'fixtures'));
        assert.ok(removed >= 1, 'Expected temp artifact count >= 1');
        assert.strictEqual(fs.existsSync(tempRepoArtifact), false, 'Temp fixture file should be removed');
        assert.strictEqual(fs.existsSync(trackedSamplePath), true, 'Tracked JSON fixture must remain intact');
      } finally {
        if (fs.existsSync(tempRepoArtifact)) fs.rmSync(tempRepoArtifact, { force: true });
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
    console.log('  ✓ PASS: cleanWorkspace preserves tracked apify_dataset_sample.json and removes temp media.');
  }

  // 2. .gitattributes & migration LF lock check
  console.log('\n[2] .gitattributes & Migration LF Line-Ending Check...');
  {
    const rootDir = path.join(__dirname, '..');
    const gitattributesPath = path.join(rootDir, '.gitattributes');
    assert.strictEqual(fs.existsSync(gitattributesPath), true, 'Root .gitattributes must exist');
    const gitattributes = fs.readFileSync(gitattributesPath, 'utf8');
    assert.ok(gitattributes.includes('db/migrations/*.sql text eol=lf'), '.gitattributes must lock db/migrations/*.sql to LF');
    assert.ok(gitattributes.includes('*.sql text eol=lf'), '.gitattributes must lock *.sql to LF');

    const migrationsDir = path.join(rootDir, 'db', 'migrations');
    for (const file of fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'))) {
      const content = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      assert.strictEqual(content.includes('\r\n'), false, `Migration ${file} must use LF only (no CRLF)`);
    }
    console.log('  ✓ PASS: .gitattributes and all db/migrations/*.sql files use LF cleanly.');
  }

  // 3. YouTubeService.getVideoDetails AbortSignal & timeout check
  console.log('\n[3] YouTubeService.getVideoDetails AbortSignal & Timeout Check...');
  {
    const seenSignals: boolean[] = [];
    const hangingFetch = makeAbortAwareDelayFetch(5000, () => new Response('{}', { status: 200 }));
    const instrumentedHangingFetch = ((url: string | URL | Request, init?: RequestInit) => {
      seenSignals.push(Boolean(init?.signal));
      return hangingFetch(url, init);
    }) as typeof fetch;

    const start = Date.now();
    await assert.rejects(
      () =>
        YouTubeService.getVideoDetails('vid_hang_1', 'yt_tok', {
          timeoutMs: 120,
          fetchFn: instrumentedHangingFetch,
        }),
      /timed out/i
    );
    const elapsed = Date.now() - start;
    assert.strictEqual(seenSignals[0], true, 'getVideoDetails must attach AbortSignal to fetch');
    assert.ok(elapsed < 1000, `Expected fast timeout abort (<1000ms), got ${elapsed}ms`);

    // Verify 403 fallback fetch also receives AbortSignal and respects remaining timeout
    let callIdx = 0;
    const fallbackFetch = ((url: string | URL | Request, init?: RequestInit) => {
      callIdx++;
      seenSignals.push(Boolean(init?.signal));
      if (callIdx === 1) {
        return Promise.resolve(new Response('Forbidden part', { status: 403 }));
      }
      return makeAbortAwareDelayFetch(5000, () => new Response('{}', { status: 200 }))(url, init);
    }) as typeof fetch;

    await assert.rejects(
      () =>
        YouTubeService.getVideoDetails('vid_fallback_1', 'yt_tok', {
          timeoutMs: 300,
          fetchFn: fallbackFetch,
        }),
      /timed out|budget exhausted/i
    );
    assert.strictEqual(callIdx, 2, '403 primary should attempt bounded fallback once');
    assert.strictEqual(seenSignals.every(Boolean), true, 'Every YouTube fetch must include an AbortSignal');
    console.log('  ✓ PASS: getVideoDetails attaches AbortSignal to primary and fallback fetches and times out cleanly.');
  }

  // 4. inspectMp4TracksFromUrl deadline check
  console.log('\n[4] inspectMp4TracksFromUrl Deadline Budget Check...');
  {
    let fetchCount = 0;
    const zeroBudget = await inspectMp4TracksFromUrl(
      'https://www.googleapis.com/drive/v3/files/drv_123?alt=media',
      {},
      {
        deadlineMs: Date.now() - 10,
        fetchFn: (() => {
          fetchCount++;
          return Promise.resolve(new Response('', { status: 200 }));
        }) as typeof fetch,
      }
    );
    assert.strictEqual(fetchCount, 0, 'Exhausted deadline must not dispatch new Drive HTTP requests');
    assert.strictEqual(zeroBudget.valid, false);
    assert.ok(/budget exhausted/i.test(zeroBudget.error || ''));

    const slowDriveFetch = makeAbortAwareDelayFetch(5000, () => new Response('', { status: 200 }));
    const t0 = Date.now();
    const timedOutInspect = await inspectMp4TracksFromUrl(
      'https://www.googleapis.com/drive/v3/files/drv_123?alt=media',
      {},
      { deadlineMs: Date.now() + 150, fetchFn: slowDriveFetch }
    );
    const dt = Date.now() - t0;
    assert.strictEqual(timedOutInspect.valid, false);
    assert.ok(/timed out|failed/i.test(timedOutInspect.error || ''));
    assert.ok(dt < 1000, `Expected bounded Drive abort (<1000ms), got ${dt}ms`);
    console.log('  ✓ PASS: inspectMp4TracksFromUrl stops before exceeding deadline budget.');
  }

  // 5. PipelineService.verifyPublishedUpload coalescing & timeout budget enforcement
  console.log('\n[5] PipelineService.verifyPublishedUpload Coalescing & Budget Check...');
  {
    Repository.resetDemo();
    const job = await Repository.addUploadJob({
      reel_id: 'reel_VerifyCoalesce1',
      shortcode: 'VerifyCoalesce1',
      profile_id: 'prof_test',
      account_username: 'zackdfilms',
      original_reel_url: 'https://www.instagram.com/reel/VerifyCoalesce1/',
      caption: 'Original IG caption',
      drive_file_id: 'drv_coalesce_1',
      drive_file_url: 'https://drive.google.com/file/d/drv_coalesce_1/view',
      youtube_video_id: 'yt_coalesce_1',
      youtube_video_url: 'https://youtube.com/shorts/yt_coalesce_1',
      ai_youtube_title: 'Fresh Verified Short Title',
      ai_youtube_description: 'Fresh original description about coral reefs #shorts',
      ai_hashtags_json: JSON.stringify(['#shorts', '#coral', '#ocean']),
      ai_keywords_json: JSON.stringify(['coral', 'ocean']),
      ai_youtube_category_id: '28',
      ai_originality_status: 'PASSED',
      status: 'COMPLETED',
    });

    const mp4Bytes = buildMinimalFtypMoovMp4();
    let driveCalls = 0;
    let ytCalls = 0;

    const okFetch = makeAbortAwareDelayFetch(60, (url) => {
      if (url.includes('googleapis.com/drive/v3/files')) {
        driveCalls++;
        return new Response(mp4Bytes as unknown as BodyInit, {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': `bytes 0-${mp4Bytes.byteLength - 1}/${mp4Bytes.byteLength}`,
          },
        });
      }
      if (url.includes('googleapis.com/youtube/v3/videos')) {
        ytCalls++;
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'yt_coalesce_1',
                snippet: {
                  title: 'Fresh Verified Short Title',
                  description: 'Fresh original description about coral reefs #shorts',
                  channelId: 'UC_MOCK',
                  categoryId: '28',
                  tags: ['coral', 'ocean'],
                },
                status: {
                  privacyStatus: 'private',
                  uploadStatus: 'processed',
                },
                contentDetails: { duration: 'PT15S' },
                processingDetails: { processingStatus: 'succeeded' },
                fileDetails: {
                  videoStreams: [{ codec: 'h264', widthPixels: 720, heightPixels: 1280 }],
                  audioStreams: [{ codec: 'aac', channelCount: 2 }],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return new Response('Not found', { status: 404 });
    });

    const [r1, r2, r3] = await Promise.all([
      PipelineService.verifyPublishedUpload(job.id, {
        maxPollAttempts: 3,
        skipDelay: true,
        totalTimeoutMs: 5000,
        driveToken: 'drv_tok',
        youtubeToken: 'yt_tok',
        fetchFn: okFetch,
      }),
      PipelineService.verifyPublishedUpload(job.id, {
        maxPollAttempts: 3,
        skipDelay: true,
        totalTimeoutMs: 5000,
        driveToken: 'drv_tok',
        youtubeToken: 'yt_tok',
        fetchFn: okFetch,
      }),
      PipelineService.verifyPublishedUpload(job.id, {
        maxPollAttempts: 3,
        skipDelay: true,
        totalTimeoutMs: 5000,
        driveToken: 'drv_tok',
        youtubeToken: 'yt_tok',
        fetchFn: okFetch,
      }),
    ]);

    assert.strictEqual(driveCalls, 1, '3 concurrent /verify calls must coalesce into 1 Drive call');
    assert.strictEqual(ytCalls, 1, '3 concurrent /verify calls must coalesce into 1 YouTube call');
    assert.strictEqual(r1.verificationTimedOut, false);
    assert.strictEqual(r1.driveInspection.hasAudioTrack, true);
    assert.strictEqual(r1.youtubeInspection.processingStatus, 'succeeded');
    assert.strictEqual(r1.youtubeInspection.shortsEligible, true);
    assert.strictEqual(r2.youtubeInspection.title, r1.youtubeInspection.title);
    assert.strictEqual(r3.driveInspection.width, 720);

    // After in-flight settles, sequential retry runs normally
    await PipelineService.verifyPublishedUpload(job.id, {
      maxPollAttempts: 1,
      skipDelay: true,
      totalTimeoutMs: 5000,
      driveToken: 'drv_tok',
      youtubeToken: 'yt_tok',
      fetchFn: okFetch,
    });
    assert.strictEqual(ytCalls, 2, 'Subsequent verify after settlement should execute a fresh check');

    // Enforce budget timeout when upstream YouTube stays in 'processing' / slows down past budget
    let slowYtCalls = 0;
    const budgetTestFetch = makeAbortAwareDelayFetch(90, (url) => {
      if (url.includes('googleapis.com/drive/v3/files')) {
        return new Response(mp4Bytes as unknown as BodyInit, {
          status: 206,
          headers: {
            'content-type': 'video/mp4',
            'content-range': `bytes 0-${mp4Bytes.byteLength - 1}/${mp4Bytes.byteLength}`,
          },
        });
      }
      slowYtCalls++;
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 'yt_coalesce_1',
              snippet: { title: 'Fresh Verified Short Title', description: '...', channelId: 'UC', categoryId: '28', tags: [] },
              status: { privacyStatus: 'private', uploadStatus: 'uploaded' },
              contentDetails: {},
              processingDetails: { processingStatus: 'processing' },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    });

    const tStart = Date.now();
    const timedReport = await PipelineService.verifyPublishedUpload(job.id, {
      maxPollAttempts: 3,
      skipDelay: false,
      totalTimeoutMs: 500,
      driveToken: 'drv_tok',
      youtubeToken: 'yt_tok',
      fetchFn: budgetTestFetch,
    });
    const tElapsed = Date.now() - tStart;

    assert.ok(tElapsed < 1200, `Bounded verify must finish fast near budget (500ms), got ${tElapsed}ms`);
    assert.strictEqual(timedReport.verificationTimedOut, true, 'Must report verificationTimedOut when retry budget exhausted');
    assert.strictEqual(timedReport.youtubeInspection.timedOut, true);
    assert.strictEqual(slowYtCalls, 1, 'Should not sleep 1500ms+ for attempt 2 when <500ms remains');
    assert.notStrictEqual(
      timedReport.youtubeInspection.processingStatus,
      'succeeded',
      'Must never fake succeeded status when YouTube reported processing/timed out'
    );

    console.log('  ✓ PASS: Coalescing deduplicates concurrent /verify calls and honors totalTimeoutMs without faking results.');
  }

  console.log('\n================================================================');
  console.log('PHASE 11K.2A SUITE PASSED: ALL CHECKS OK');
  console.log('================================================================');
}

runTests().catch((err) => {
  console.error('❌ PHASE 11K.2A TEST FAILED:', err);
  process.exit(1);
});
