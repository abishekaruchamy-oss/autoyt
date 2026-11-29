/**
 * tests/mp4-audio-inspector-and-muxer.test.ts
 *
 * Verifies Pure-TS ISO BMFF MP4 audio+video track inspection, DASH video-only rejection,
 * progressive vs DASH candidate ranking, DASH XML manifest parsing, and in-RAM fMP4 audio+video muxing
 * across MediaResolver, ApifyReelFallbackProvider, GoogleDriveService, and YouTubeService.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import {
  inspectMetaUrlCodecTag,
  inspectMp4TracksFromBytes,
  inspectMp4TracksFromUrl,
  muxDashVideoAndAudioMp4,
  parseDashManifestXml,
} from '../src/server/media/mp4Inspector';
import { MediaResolver } from '../src/server/media/MediaResolver';
import { GoogleDriveService } from '../src/server/services/googleDriveService';
import { YouTubeService } from '../src/server/services/youtubeService';
import { encryptToken } from '../src/lib/crypto';
import { publicResolverCircuitBreaker } from '../src/server/media/rateLimiter';

function u32(val: number): Uint8Array {
  const b = new Uint8Array(4);
  b[0] = (val >>> 24) & 0xff;
  b[1] = (val >>> 16) & 0xff;
  b[2] = (val >>> 8) & 0xff;
  b[3] = val & 0xff;
  return b;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function box(type: string, ...parts: Uint8Array[]): Uint8Array {
  const body = concat(parts);
  const hdr = concat([u32(8 + body.byteLength), Buffer.from(type, 'ascii')]);
  return concat([hdr, body]);
}

function makeFtyp(): Uint8Array {
  return box('ftyp', Buffer.from('iso6', 'ascii'), u32(1), Buffer.from('iso6mp41dash', 'ascii'));
}

function makeMvhd(timescale = 1000, duration = 10000): Uint8Array {
  const b = new Uint8Array(100);
  b.set(u32(0), 0); // ver/flags
  b.set(u32(timescale), 12);
  b.set(u32(duration), 16);
  b.set(u32(0x00010000), 20); // rate
  b.set(u32(2), 96); // next_track_ID = 2
  return box('mvhd', b);
}

function makeTrak(trackId: number, handler: 'vide' | 'soun', codecFourCc: string, timescale = 1000, includeStblOffsets = false, samplePayloadOffset = 0, samplePayloadBytes = 0): Uint8Array {
  const tkhd = new Uint8Array(84);
  tkhd.set(u32(3), 0); // ver 0 flags 3
  tkhd.set(u32(trackId), 12);
  const mdhd = new Uint8Array(24);
  mdhd.set(u32(timescale), 12);
  mdhd.set(u32(timescale * 5), 16);
  const hdlr = concat([u32(0), u32(0), Buffer.from(handler, 'ascii'), new Uint8Array(12)]);
  const stsdEntry = box(codecFourCc, new Uint8Array(16));
  const stsd = box('stsd', u32(0), u32(1), stsdEntry);
  const stblChildren: Uint8Array[] = [stsd];
  if (includeStblOffsets && samplePayloadBytes > 0) {
    stblChildren.push(box('stts', u32(0), u32(1), u32(1), u32(1024)));
    stblChildren.push(box('stsc', u32(0), u32(1), u32(1), u32(1), u32(1)));
    stblChildren.push(box('stsz', u32(0), u32(0), u32(1), u32(samplePayloadBytes)));
    stblChildren.push(box('stco', u32(0), u32(1), u32(samplePayloadOffset)));
  } else {
    stblChildren.push(box('stts', u32(0), u32(0)));
    stblChildren.push(box('stsc', u32(0), u32(0)));
    stblChildren.push(box('stsz', u32(0), u32(0), u32(0)));
    stblChildren.push(box('stco', u32(0), u32(0)));
  }
  const stbl = box('stbl', ...stblChildren);
  const minf = box('minf', stbl);
  const mdia = box('mdia', box('mdhd', mdhd), box('hdlr', hdlr), minf);
  return box('trak', box('tkhd', tkhd), mdia);
}

function makeTrex(trackId: number): Uint8Array {
  const p = new Uint8Array(20);
  p.set(u32(trackId), 4);
  p.set(u32(1), 8);
  return box('trex', p);
}

function makeFragment(trackId: number, seq: number, decodeTime: number, payload: Uint8Array): { moof: Uint8Array; mdat: Uint8Array } {
  const mfhd = box('mfhd', u32(0), u32(seq));
  const tfhd = box('tfhd', u32(0x020000), u32(trackId));
  const tfdt = box('tfdt', u32(0x00000000), u32(decodeTime));
  const trunPlaceholder = box('trun', u32(0x000301), u32(1), u32(0), u32(512), u32(payload.byteLength));
  const traf = box('traf', tfhd, tfdt, trunPlaceholder);
  const moof = box('moof', mfhd, traf);
  // Patch trun.data_offset inside moof = moof.byteLength + 8
  const trunOff = moof.byteLength - trunPlaceholder.byteLength;
  moof.set(u32(moof.byteLength + 8), trunOff + 16);
  const mdat = box('mdat', payload);
  return { moof, mdat };
}

function buildDashVideoOnlyFmp4(): Uint8Array {
  const ftyp = makeFtyp();
  const moov = box('moov', makeMvhd(), makeTrak(1, 'vide', 'vp09', 90000), box('mvex', makeTrex(1)));
  const frag1 = makeFragment(1, 1, 0, Uint8Array.from([0x11, 0x22, 0x33, 0x44]));
  return concat([ftyp, moov, frag1.moof, frag1.mdat]);
}

function buildDashAudioOnlyFmp4(): Uint8Array {
  const ftyp = makeFtyp();
  const moov = box('moov', makeMvhd(), makeTrak(1, 'soun', 'mp4a', 44100), box('mvex', makeTrex(1)));
  const frag1 = makeFragment(1, 1, 0, Uint8Array.from([0xaa, 0xbb, 0xcc, 0xdd]));
  return concat([ftyp, moov, frag1.moof, frag1.mdat]);
}

function buildProgressiveM4a(): Uint8Array {
  const ftyp = makeFtyp();
  const sampleBytes = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0xca, 0xfe]);
  const placeholderMoov = box('moov', makeMvhd(), makeTrak(1, 'soun', 'mp4a', 44100, true, 999, sampleBytes.byteLength));
  const realOffset = ftyp.byteLength + placeholderMoov.byteLength + 8;
  const realMoov = box('moov', makeMvhd(), makeTrak(1, 'soun', 'mp4a', 44100, true, realOffset, sampleBytes.byteLength));
  const mdat = box('mdat', sampleBytes);
  return concat([ftyp, realMoov, mdat]);
}

function buildMuxedProgressiveMp4(): Uint8Array {
  const ftyp = makeFtyp();
  const moov = box(
    'moov',
    makeMvhd(),
    makeTrak(1, 'vide', 'avc1', 90000),
    makeTrak(2, 'soun', 'mp4a', 44100),
    box('mvex', makeTrex(1), makeTrex(2))
  );
  const mdat = box('mdat', Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]));
  return concat([ftyp, moov, mdat]);
}

async function runTests(): Promise<void> {
  let passed = 0;
  const check = (cond: boolean, name: string) => {
    assert.ok(cond, name);
    passed++;
    console.log(`  ✓ PASS: ${name}`);
  };

  console.log('================================================================');
  console.log('MP4 AUDIO+VIDEO INSPECTOR & IN-RAM fMP4 MUXER SUITE');
  console.log('================================================================\n');

  // 1. Meta efg codec tag decoding
  const dashEfg = Buffer.from(JSON.stringify({ vencode_tag: 'ig-xpvds.clips.igwww-C3.dash_r2evevp9-r1gen2vp9_q80', duration_s: 35, bitrate: 3202849 })).toString('base64');
  const progEfg = Buffer.from(JSON.stringify({ vencode_tag: 'ig-xpvds.clips.progressive_q80', duration_s: 35, bitrate: 2100000 })).toString('base64');
  const dashHint = inspectMetaUrlCodecTag(`https://scontent.fbcdn.net/v.mp4?efg=${encodeURIComponent(dashEfg)}`);
  const progHint = inspectMetaUrlCodecTag(`https://scontent.fbcdn.net/v.mp4?efg=${encodeURIComponent(progEfg)}`);
  check(dashHint.isDashVideoOnly && !progHint.isDashVideoOnly && progHint.isProgressiveMuxed, '1. Meta efg vencode_tag identifies DASH video-only vs progressive muxed MP4');

  // 2. DASH MPD manifest parser
  const xml = `
    <MPD><Period>
      <AdaptationSet mimeType="video/mp4">
        <Representation id="v1" codecs="avc1.4d401f" bandwidth="900000"><BaseURL>https://scontent.fbcdn.net/vid_avc.mp4&amp;token=1</BaseURL></Representation>
        <Representation id="v2" codecs="vp09.00" bandwidth="1200000"><BaseURL>http://127.0.0.1/evil.mp4</BaseURL></Representation>
      </AdaptationSet>
      <AdaptationSet mimeType="audio/mp4">
        <Representation id="a1" codecs="mp4a.40.2" bandwidth="64000"><BaseURL>https://scontent.fbcdn.net/aud_aac.mp4&amp;token=2</BaseURL></Representation>
      </AdaptationSet>
    </Period></MPD>
  `;
  const parsedManifest = parseDashManifestXml(xml);
  check(
    parsedManifest.videoCandidates.length === 1 &&
      parsedManifest.audioCandidates.length === 1 &&
      parsedManifest.videoCandidates[0].url === 'https://scontent.fbcdn.net/vid_avc.mp4&token=1' &&
      parsedManifest.audioCandidates[0].url === 'https://scontent.fbcdn.net/aud_aac.mp4&token=2',
    '2. DASH XML parser extracts HTTPS video+audio BaseURLs and blocks SSRF loopback URLs'
  );

  // 3. Binary track inspection: video-only DASH vs muxed progressive
  const videoOnlyBuf = buildDashVideoOnlyFmp4();
  const audioOnlyBuf = buildDashAudioOnlyFmp4();
  const progM4aBuf = buildProgressiveM4a();
  const muxedProgBuf = buildMuxedProgressiveMp4();

  const voInspect = inspectMp4TracksFromBytes(videoOnlyBuf);
  const muxInspect = inspectMp4TracksFromBytes(muxedProgBuf);
  check(
    voInspect.hasMoov && voInspect.hasVideoTrack && !voInspect.hasAudioTrack && voInspect.videoCodecs.includes('vp09'),
    '3a. inspectMp4TracksFromBytes detects video-only vp09 DASH MP4 lacking soun audio track'
  );
  check(
    muxInspect.hasMoov && muxInspect.hasVideoTrack && muxInspect.hasAudioTrack && muxInspect.videoCodecs.includes('avc1') && muxInspect.audioCodecs.includes('mp4a'),
    '3b. inspectMp4TracksFromBytes verifies both avc1 video and mp4a audio tracks on muxed MP4'
  );

  // 4. Pure-TS fMP4 Audio+Video Muxing (both fMP4 audio AND progressive M4A audio)
  const muxedFromFmp4 = muxDashVideoAndAudioMp4(videoOnlyBuf, audioOnlyBuf);
  const muxedFmp4Inspect = inspectMp4TracksFromBytes(muxedFromFmp4);
  check(
    muxedFmp4Inspect.hasMoov &&
      muxedFmp4Inspect.hasVideoTrack &&
      muxedFmp4Inspect.hasAudioTrack &&
      muxedFmp4Inspect.videoTrackIds[0] === 1 &&
      muxedFmp4Inspect.audioTrackIds[0] === 2 &&
      muxedFmp4Inspect.videoCodecs.includes('vp09') &&
      muxedFmp4Inspect.audioCodecs.includes('mp4a'),
    '4a. muxDashVideoAndAudioMp4 merges DASH video fMP4 + DASH audio fMP4 into valid Track 1 (vide) + Track 2 (soun) MP4'
  );

  const muxedFromM4a = muxDashVideoAndAudioMp4(videoOnlyBuf, progM4aBuf);
  const muxedM4aInspect = inspectMp4TracksFromBytes(muxedFromM4a);
  check(
    muxedM4aInspect.hasMoov &&
      muxedM4aInspect.hasVideoTrack &&
      muxedM4aInspect.hasAudioTrack &&
      muxedM4aInspect.audioCodecs.includes('mp4a'),
    '4b. muxDashVideoAndAudioMp4 converts and merges DASH video fMP4 + non-fragmented progressive M4A audio into valid muxed MP4'
  );

  // 5. Fail-closed upload guards: Drive, YouTube, and MediaResolver reject silent video-only MP4
  const origFetch = globalThis.fetch;
  const raw = new DatabaseSync(':memory:');
  raw.exec(fs.readFileSync(path.join(process.cwd(), 'db', 'd1-schema.sql'), 'utf8'));
  for (const f of fs.readdirSync(path.join(process.cwd(), 'db', 'migrations')).filter((x) => x.endsWith('.sql')).sort()) {
    try { raw.exec(fs.readFileSync(path.join(process.cwd(), 'db', 'migrations', f), 'utf8')); } catch {}
  }
  Repository.setD1Database(createSqliteD1Adapter(raw));
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.RESOLVER_REQUEST_SPACING_MS = '0';
  publicResolverCircuitBreaker.reset();

  try {
    let driveUploadInitiated = false;
    let ytUploadInitiated = false;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.includes('scontent.fbcdn.net/silent_only.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : videoOnlyBuf, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(videoOnlyBuf.byteLength) },
        });
      }
      if (u.includes('scontent.fbcdn.net/audio_only.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : audioOnlyBuf, {
          status: 200,
          headers: { 'content-type': 'audio/mp4', 'content-length': String(audioOnlyBuf.byteLength) },
        });
      }
      if (u.includes('scontent.fbcdn.net/muxed_ok.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : muxedProgBuf, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(muxedProgBuf.byteLength) },
        });
      }
      if (u.includes('drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (u.includes('upload/drive/v3/files?uploadType=resumable')) {
        driveUploadInitiated = true;
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/up1' } });
      }
      if (u.includes('upload/youtube/v3/videos?uploadType=resumable')) {
        ytUploadInitiated = true;
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/yt1' } });
      }
      return new Response('', { status: 404 });
    }) as typeof fetch;

    const valSilent = await MediaResolver.validateMediaStream('https://scontent.fbcdn.net/silent_only.mp4');
    check(!valSilent.isValid && valSilent.status === 'MEDIA_MISSING_AUDIO', '5a. MediaResolver.validateMediaStream rejects video-only MP4 with MEDIA_MISSING_AUDIO');

    let driveRejectedSilent = false;
    try {
      await GoogleDriveService.streamVideoToDrive('https://scontent.fbcdn.net/silent_only.mp4', 'silent.mp4', 'fld1', 'tok1');
    } catch (e: any) {
      driveRejectedSilent = String(e?.message || '').includes('MISSING_AUDIO_TRACK');
    }
    check(driveRejectedSilent && !driveUploadInitiated, '5b. GoogleDriveService.streamVideoToDrive blocks video-only stream BEFORE initiating upload');

    let ytRejectedSilent = false;
    try {
      await YouTubeService.streamVideoToYouTube('https://scontent.fbcdn.net/silent_only.mp4', { caption: 'test' }, 'tok2');
    } catch (e: any) {
      ytRejectedSilent = String(e?.message || '').includes('MISSING_AUDIO_TRACK');
    }
    check(ytRejectedSilent && !ytUploadInitiated, '5c. YouTubeService.streamVideoToYouTube blocks silent video BEFORE initiating YouTube upload or burning quota');

    // 6. Apify ranking selects progressive muxed over higher-res DASH video-only, and Drive trashing + muxed upload works
    await Repository.addApifyAccount({
      id: 'apify_mux_test',
      account_name: 'mux-apify',
      encrypted_api_token: encryptToken('apify_tok_mux'),
      plan_type: 'FREE',
      monthly_budget_usd: 5,
      current_month_usage_usd: 0,
      is_default: true,
      is_active: true,
      connection_status: 'CONNECTED',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });

    let trashedOldFile = false;
    let uploadedMuxedBody: Uint8Array | null = null;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input);
      if (u.startsWith('https://www.instagram.com/')) return new Response('rl', { status: 429 });
      if (u.includes('/acts/') && u.includes('/runs') && init?.method === 'POST') {
        return new Response(JSON.stringify({ data: { id: 'run_mux_1', status: 'SUCCEEDED', defaultDatasetId: 'ds_mux_1', usageTotalUsd: 0.01 } }), { status: 201 });
      }
      if (u.includes('/actor-runs/run_mux_1')) {
        return new Response(JSON.stringify({ data: { id: 'run_mux_1', status: 'SUCCEEDED', defaultDatasetId: 'ds_mux_1', usageTotalUsd: 0.01 } }), { status: 200 });
      }
      if (u.includes('/datasets/ds_mux_1/items')) {
        return new Response(
          JSON.stringify([
            {
              shortCode: 'MuxRank001',
              ownerUsername: 'zackdfilms',
              caption: 'Clip',
              videoUrl: `https://scontent.fbcdn.net/dash_video.mp4?efg=${encodeURIComponent(dashEfg)}`,
              audioUrl: 'https://scontent.fbcdn.net/dash_audio.mp4',
              videoVersions: [
                { width: 1080, height: 1920, url: `https://scontent.fbcdn.net/dash_video.mp4?efg=${encodeURIComponent(dashEfg)}` },
                { width: 720, height: 1280, url: `https://scontent.fbcdn.net/muxed_ok.mp4?efg=${encodeURIComponent(progEfg)}` },
              ],
            },
          ]),
          { status: 200 }
        );
      }
      if (u.includes('scontent.fbcdn.net/dash_video.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : videoOnlyBuf, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(videoOnlyBuf.byteLength) } });
      }
      if (u.includes('scontent.fbcdn.net/dash_audio.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : audioOnlyBuf, { status: 200, headers: { 'content-type': 'audio/mp4', 'content-length': String(audioOnlyBuf.byteLength) } });
      }
      if (u.includes('scontent.fbcdn.net/muxed_ok.mp4')) {
        return new Response(init?.method === 'HEAD' ? null : muxedProgBuf, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(muxedProgBuf.byteLength) } });
      }
      if (u.includes('drive/v3/files?q=')) {
        return new Response(JSON.stringify({ files: [{ id: 'old_silent_drv', name: 'mux_out.mp4' }] }), { status: 200 });
      }
      if (u.includes('drive/v3/files/old_silent_drv?alt=media')) {
        return new Response(init?.method === 'HEAD' ? null : videoOnlyBuf, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(videoOnlyBuf.byteLength) } });
      }
      if (u.endsWith('drive/v3/files/old_silent_drv') && init?.method === 'PATCH') {
        trashedOldFile = true;
        return new Response(JSON.stringify({ id: 'old_silent_drv', trashed: true }), { status: 200 });
      }
      if (u.includes('upload/drive/v3/files?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.test/mux_up' } });
      }
      if (u === 'https://upload.drive.test/mux_up') {
        uploadedMuxedBody = new Uint8Array(init?.body as Uint8Array);
        return new Response(JSON.stringify({ id: 'new_muxed_drv', name: 'mux_out.mp4', webViewLink: 'https://drive.google.com/file/d/new_muxed_drv/view' }), { status: 200 });
      }
      if (u.includes('drive/v3/files/new_muxed_drv?alt=media')) {
        const payload = uploadedMuxedBody || muxedFromFmp4;
        return new Response(init?.method === 'HEAD' ? null : payload, { status: 200, headers: { 'content-type': 'video/mp4', 'content-length': String(payload.byteLength) } });
      }
      if (u.includes('upload/youtube/v3/videos?uploadType=resumable')) {
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.test/mux_yt' } });
      }
      if (u === 'https://upload.youtube.test/mux_yt') {
        return new Response(JSON.stringify({ id: 'yt_muxed_vid_ok' }), { status: 200 });
      }
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const rankedRes = await MediaResolver.resolveReel('https://www.instagram.com/reel/MuxRank001/');
    check(
      rankedRes.success && rankedRes.mediaUrl?.includes('muxed_ok.mp4') && !rankedRes.audioUrl && rankedRes.hasAudioTrack === true,
      '6a. Apify fallback ranks progressive muxed stream above higher-res DASH video-only'
    );

    const muxDriveRes = await GoogleDriveService.streamMuxedVideoAndAudioToDrive(
      `https://scontent.fbcdn.net/dash_video.mp4?efg=${encodeURIComponent(dashEfg)}`,
      'https://scontent.fbcdn.net/dash_audio.mp4',
      'mux_out.mp4',
      'fld1',
      'drv_tok'
    );
    const ytAfterMux = await YouTubeService.streamVideoToYouTube(
      GoogleDriveService.getMediaDownloadUrl(muxDriveRes.fileId),
      { caption: 'Muxed Clip', privacyStatus: 'private' },
      'yt_tok',
      { sourceHeaders: GoogleDriveService.getAuthHeaders('drv_tok') }
    );
    check(
      trashedOldFile &&
        muxDriveRes.fileId === 'new_muxed_drv' &&
        uploadedMuxedBody !== null &&
        inspectMp4TracksFromBytes(uploadedMuxedBody).hasAudioTrack === true &&
        ytAfterMux.videoId === 'yt_muxed_vid_ok',
      '6b. streamMuxedVideoAndAudioToDrive trashes silent existing file, muxes DASH tracks in RAM, and passes YouTube audio guard'
    );

    console.log(`\n================================================================`);
    console.log(`MP4 AUDIO+VIDEO & MUXER TEST SUMMARY: ${passed} ASSERTIONS PASSED, 0 FAILED`);
    console.log(`================================================================`);
  } finally {
    globalThis.fetch = origFetch;
  }
}

runTests().catch((err) => {
  console.error('MP4 inspector & muxer test failed:', err);
  process.exit(1);
});
