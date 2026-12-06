/**
 * mp4Inspector.ts
 * Cloud-native ISO BMFF / MP4 Track Inspector & Pure-TypeScript In-Memory fMP4 Muxer.
 *
 * Capabilities (Zero local SSD writes, Zero FFmpeg subprocesses, Cloudflare Workers compatible):
 * 1. Inspects Meta `efg` query tag metadata (detects DASH video-only vs progressive muxed hints).
 * 2. Parses MPEG-DASH MPD XML manifests (`video_dash_manifest`) extracting SSRF-safe video & audio URLs.
 * 3. Parses ISO BMFF `moov -> trak -> mdia -> (hdlr, mdhd, minf -> stbl -> stsd)` & `mvex` boxes
 *    using bounded HTTP Range requests (`<= 256 KB` RAM) to verify BOTH video (`vide`) and audio (`soun`) tracks.
 * 4. Muxes separate DASH video-only fMP4 + DASH audio-only fMP4 (or non-fragmented `.m4a`) purely in RAM
 *    into a single interleaved playable MP4 containing both track 1 (`vide`) and track 2 (`soun`).
 */

import {
  isInstagramWebpageUrl,
  isPermittedAudioContentType,
  isPermittedVideoContentType,
  isValidPublicMediaUrl,
  parseTotalBytesFromContentRange,
  redactMediaUrl,
  safeFetchWithValidatedRedirects,
} from './streamValidation';

export const MAX_RAM_MUX_BYTES = 20 * 1024 * 1024; // Conservative 20 MiB combined ceiling for Cloudflare Worker 128 MiB isolate RAM safety

export interface MetaUrlCodecHint {
  vencodeTag: string | null;
  isDashVideoOnly: boolean;
  isDashAudio: boolean;
  isProgressiveMuxed: boolean;
  durationSeconds?: number;
  bitrate?: number;
}

export interface Mp4TrackSummary {
  trackId: number;
  handlerType: string; // 'vide' | 'soun' | other FourCC
  codecs: string[];
  timescale: number;
  duration: number;
  width?: number;
  height?: number;
  channelCount?: number;
  sampleRate?: number;
}

export interface Mp4TrackInspectionResult {
  valid: boolean;
  atomType?: string;
  majorBrand?: string;
  hasMoov: boolean;
  hasVideoTrack: boolean;
  hasAudioTrack: boolean;
  videoTrackIds: number[];
  audioTrackIds: number[];
  videoCodecs: string[];
  audioCodecs: string[];
  tracks: Mp4TrackSummary[];
  width?: number;
  height?: number;
  aspectRatio?: string | null;
  isVertical?: boolean | null;
  channelCount?: number;
  sampleRate?: number;
  isFragmentedDash: boolean;
  totalBytes?: number;
  durationSeconds?: number;
  contentType?: string | null;
  error?: string;
}

export interface DashManifestCandidate {
  url: string;
  mimeType: string;
  codecs: string;
  bandwidth: number;
  width?: number;
  height?: number;
}

export interface ParsedDashManifest {
  videoCandidates: DashManifestCandidate[];
  audioCandidates: DashManifestCandidate[];
}

interface ParsedBox {
  type: string;
  start: number; // absolute offset in buffer
  headerSize: number; // 8 or 16
  size: number; // total box size
  end: number; // start + size
  payloadStart: number;
}

function readUInt32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset] << 24) |
      (buf[offset + 1] << 16) |
      (buf[offset + 2] << 8) |
      buf[offset + 3]) >>>
    0
  );
}

function readUInt16BE(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 8) | buf[offset + 1]) >>> 0;
}

function writeUInt32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function readUInt64AsNumber(buf: Uint8Array, offset: number): number {
  const hi = readUInt32BE(buf, offset);
  const lo = readUInt32BE(buf, offset + 4);
  return hi * 4294967296 + lo;
}

function writeBigUInt64BE(buf: Uint8Array, offset: number, value: bigint): void {
  const hi = Number((value >> BigInt(32)) & BigInt(0xffffffff));
  const lo = Number(value & BigInt(0xffffffff));
  writeUInt32BE(buf, offset, hi);
  writeUInt32BE(buf, offset + 4, lo);
}

function readAscii(buf: Uint8Array, start: number, len: number): string {
  let out = '';
  for (let i = 0; i < len && start + i < buf.length; i++) {
    out += String.fromCharCode(buf[start + i]);
  }
  return out;
}

function parseBoxesInRange(buf: Uint8Array, rangeStart: number, rangeEnd: number): ParsedBox[] {
  const boxes: ParsedBox[] = [];
  let offset = rangeStart;
  const limit = Math.min(rangeEnd, buf.length);

  while (offset + 8 <= limit) {
    const rawSize = readUInt32BE(buf, offset);
    const type = readAscii(buf, offset + 4, 4);
    let headerSize = 8;
    let size = rawSize;

    if (rawSize === 1) {
      if (offset + 16 > limit) break;
      headerSize = 16;
      size = readUInt64AsNumber(buf, offset + 8);
    } else if (rawSize === 0) {
      size = limit - offset;
    }

    if (size < headerSize || offset + size > limit + 0) {
      // If top-level truncated, stop cleanly
      if (rawSize >= headerSize) {
        boxes.push({
          type,
          start: offset,
          headerSize,
          size,
          end: Math.min(offset + size, limit),
          payloadStart: offset + headerSize,
        });
      }
      break;
    }

    boxes.push({
      type,
      start: offset,
      headerSize,
      size,
      end: offset + size,
      payloadStart: offset + headerSize,
    });
    offset += size;
  }

  return boxes;
}

function concatChunks(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function makeBox(type: string, payloads: Uint8Array[]): Uint8Array {
  const payloadLen = payloads.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(8 + payloadLen);
  writeUInt32BE(out, 0, out.byteLength);
  for (let i = 0; i < 4; i++) {
    out[4 + i] = type.charCodeAt(i);
  }
  let pos = 8;
  for (const p of payloads) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}

function cloneBoxSlice(buf: Uint8Array, box: ParsedBox): Uint8Array {
  return buf.slice(box.start, box.end);
}

/**
 * Decodes Meta `efg` Base64 query metadata to detect `dash_` video-only vs progressive muxed hints.
 */
export function inspectMetaUrlCodecTag(rawUrl: string): MetaUrlCodecHint {
  try {
    const parsed = new URL(rawUrl);
    const efgRaw = parsed.searchParams.get('efg');
    if (!efgRaw) {
      return { vencodeTag: null, isDashVideoOnly: false, isDashAudio: false, isProgressiveMuxed: false };
    }
    const normalized = efgRaw.replace(/-/g, '+').replace(/_/g, '/');
    const jsonText =
      typeof Buffer !== 'undefined'
        ? Buffer.from(normalized, 'base64').toString('utf8')
        : atob(normalized);
    const efg = JSON.parse(jsonText) as {
      vencode_tag?: string;
      duration_s?: number;
      bitrate?: number;
    };
    const tag = typeof efg.vencode_tag === 'string' ? efg.vencode_tag : null;
    const lower = (tag || '').toLowerCase();
    const isDash = lower.includes('dash_') || lower.includes('.dash') || lower.includes('video_dash');
    const looksAudioOnly =
      lower.includes('heaac') ||
      lower.includes('aac') ||
      lower.includes('audio') ||
      lower.includes('mp4a') ||
      lower.includes('opus');
    return {
      vencodeTag: tag,
      isDashVideoOnly: isDash && !looksAudioOnly,
      isDashAudio: looksAudioOnly,
      isProgressiveMuxed: Boolean(tag) && !isDash && !looksAudioOnly,
      durationSeconds: typeof efg.duration_s === 'number' && efg.duration_s > 0 ? efg.duration_s : undefined,
      bitrate: typeof efg.bitrate === 'number' && efg.bitrate > 0 ? efg.bitrate : undefined,
    };
  } catch {
    return { vencodeTag: null, isDashVideoOnly: false, isDashAudio: false, isProgressiveMuxed: false };
  }
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

/**
 * Parses an Instagram/Meta MPEG-DASH MPD XML manifest for direct HTTPS video & audio <BaseURL> streams.
 */
export function parseDashManifestXml(manifestXml?: string | null): ParsedDashManifest {
  const result: ParsedDashManifest = { videoCandidates: [], audioCandidates: [] };
  if (!manifestXml || typeof manifestXml !== 'string' || !manifestXml.includes('BaseURL')) {
    return result;
  }

  const unescaped = decodeXmlEntities(manifestXml);
  const adaptationRegex = /<AdaptationSet\b([^>]*)>([\s\S]*?)<\/AdaptationSet>/gi;
  let adaptMatch: RegExpExecArray | null;

  while ((adaptMatch = adaptationRegex.exec(unescaped)) !== null) {
    const adaptAttrs = adaptMatch[1] || '';
    const adaptBody = adaptMatch[2] || '';
    const adaptMimeMatch = adaptAttrs.match(/\bmimeType=["']([^"']+)["']/i);
    const adaptMime = adaptMimeMatch ? adaptMimeMatch[1].toLowerCase() : '';

    const repRegex = /<Representation\b([^>]*)>([\s\S]*?)<\/Representation>/gi;
    let repMatch: RegExpExecArray | null;
    while ((repMatch = repRegex.exec(adaptBody)) !== null) {
      const repAttrs = repMatch[1] || '';
      const repBody = repMatch[2] || '';
      const baseUrlMatch = repBody.match(/<BaseURL[^>]*>([\s\S]*?)<\/BaseURL>/i);
      if (!baseUrlMatch) continue;
      const rawUrl = decodeXmlEntities(baseUrlMatch[1].trim());
      if (!rawUrl.startsWith('https://') || isInstagramWebpageUrl(rawUrl) || !isValidPublicMediaUrl(rawUrl).isValid) {
        continue;
      }

      const repMimeMatch = repAttrs.match(/\bmimeType=["']([^"']+)["']/i);
      const codecsMatch = repAttrs.match(/\bcodecs=["']([^"']+)["']/i);
      const bwMatch = repAttrs.match(/\bbandwidth=["'](\d+)["']/i);
      const widthMatch = repAttrs.match(/\bwidth=["'](\d+)["']/i);
      const heightMatch = repAttrs.match(/\bheight=["'](\d+)["']/i);

      const mimeType = (repMimeMatch?.[1] || adaptMime || '').toLowerCase();
      const codecs = codecsMatch?.[1] || '';
      const bandwidth = bwMatch ? parseInt(bwMatch[1], 10) : 0;
      const width = widthMatch ? parseInt(widthMatch[1], 10) : undefined;
      const height = heightMatch ? parseInt(heightMatch[1], 10) : undefined;

      const entry: DashManifestCandidate = {
        url: rawUrl,
        mimeType,
        codecs,
        bandwidth: Number.isFinite(bandwidth) ? bandwidth : 0,
        width,
        height,
      };

      const isAudio =
        mimeType.startsWith('audio/') ||
        codecs.toLowerCase().includes('mp4a') ||
        codecs.toLowerCase().includes('opus') ||
        codecs.toLowerCase().includes('ac-3');
      if (isAudio) {
        result.audioCandidates.push(entry);
      } else {
        result.videoCandidates.push(entry);
      }
    }
  }

  // Prefer H.264 (avc1) over VP9/AV1 at high bandwidth when available for broadest compatibility, otherwise highest bandwidth
  result.videoCandidates.sort((a, b) => {
    const aAvc = a.codecs.toLowerCase().startsWith('avc') ? 1 : 0;
    const bAvc = b.codecs.toLowerCase().startsWith('avc') ? 1 : 0;
    if (aAvc !== bAvc) return bAvc - aAvc;
    return b.bandwidth - a.bandwidth;
  });
  result.audioCandidates.sort((a, b) => b.bandwidth - a.bandwidth);

  return result;
}

/**
 * Inspects MP4 ISO BMFF boxes (`ftyp`, `moov -> trak -> mdia -> hdlr/mdhd/stsd`, `mvex`, `moof`)
 * directly from an in-memory buffer.
 */
export function inspectMp4TracksFromBytes(
  bytes: Uint8Array,
  options?: { totalBytes?: number; contentType?: string | null }
): Mp4TrackInspectionResult {
  if (!bytes || bytes.byteLength < 12) {
    return {
      valid: false,
      hasMoov: false,
      hasVideoTrack: false,
      hasAudioTrack: false,
      videoTrackIds: [],
      audioTrackIds: [],
      videoCodecs: [],
      audioCodecs: [],
      tracks: [],
      isFragmentedDash: false,
      totalBytes: options?.totalBytes,
      contentType: options?.contentType,
      error: `Stream buffer too short (${bytes?.byteLength ?? 0} bytes) to contain MP4 header.`,
    };
  }

  const firstSize = readUInt32BE(bytes, 0);
  const firstType = readAscii(bytes, 4, 4);
  const majorBrand = readAscii(bytes, 8, 4);

  if (firstType !== 'ftyp' && firstType !== 'moov') {
    return {
      valid: false,
      atomType: firstType,
      majorBrand,
      hasMoov: false,
      hasVideoTrack: false,
      hasAudioTrack: false,
      videoTrackIds: [],
      audioTrackIds: [],
      videoCodecs: [],
      audioCodecs: [],
      tracks: [],
      isFragmentedDash: false,
      totalBytes: options?.totalBytes,
      contentType: options?.contentType,
      error: `Invalid MP4 container signature (got atom "${firstType}" instead of "ftyp").`,
    };
  }

  const topBoxes = parseBoxesInRange(bytes, 0, bytes.byteLength);
  const moovBox = topBoxes.find((b) => b.type === 'moov');
  const isFragmentedDash = topBoxes.some((b) => b.type === 'sidx' || b.type === 'moof');

  if (!moovBox || moovBox.end > bytes.byteLength) {
    return {
      valid: true,
      atomType: firstType,
      majorBrand,
      hasMoov: false,
      hasVideoTrack: false,
      hasAudioTrack: false,
      videoTrackIds: [],
      audioTrackIds: [],
      videoCodecs: [],
      audioCodecs: [],
      tracks: [],
      isFragmentedDash,
      totalBytes: options?.totalBytes,
      contentType: options?.contentType,
    };
  }

  return parseMoovBoxResult(bytes, moovBox, {
    atomType: firstType,
    atomSize: firstSize,
    majorBrand,
    isFragmentedDash,
    totalBytes: options?.totalBytes,
    contentType: options?.contentType,
  });
}

function parseMoovBoxResult(
  buf: Uint8Array,
  moovBox: ParsedBox,
  meta: {
    atomType: string;
    atomSize?: number;
    majorBrand: string;
    isFragmentedDash: boolean;
    totalBytes?: number;
    contentType?: string | null;
  }
): Mp4TrackInspectionResult {
  const moovChildren = parseBoxesInRange(buf, moovBox.payloadStart, moovBox.end);
  const mvhdBox = moovChildren.find((b) => b.type === 'mvhd');
  const mvexBox = moovChildren.find((b) => b.type === 'mvex');

  let movieDurationSeconds: number | undefined;
  if (mvhdBox && mvhdBox.end - mvhdBox.payloadStart >= 20) {
    const version = buf[mvhdBox.payloadStart];
    if (version === 0 && mvhdBox.end - mvhdBox.payloadStart >= 20) {
      const timescale = readUInt32BE(buf, mvhdBox.payloadStart + 12);
      const duration = readUInt32BE(buf, mvhdBox.payloadStart + 16);
      if (timescale > 0 && duration > 0) {
        movieDurationSeconds = Number((duration / timescale).toFixed(3));
      }
    } else if (version === 1 && mvhdBox.end - mvhdBox.payloadStart >= 32) {
      const timescale = readUInt32BE(buf, mvhdBox.payloadStart + 20);
      const duration = readUInt64AsNumber(buf, mvhdBox.payloadStart + 24);
      if (timescale > 0 && duration > 0) {
        movieDurationSeconds = Number((duration / timescale).toFixed(3));
      }
    }
  }

  const tracks: Mp4TrackSummary[] = [];
  const videoTrackIds: number[] = [];
  const audioTrackIds: number[] = [];
  const videoCodecs: string[] = [];
  const audioCodecs: string[] = [];
  let primaryWidth: number | undefined;
  let primaryHeight: number | undefined;
  let primaryChannelCount: number | undefined;
  let primarySampleRate: number | undefined;

  for (const trakBox of moovChildren.filter((b) => b.type === 'trak')) {
    const trakChildren = parseBoxesInRange(buf, trakBox.payloadStart, trakBox.end);
    const tkhd = trakChildren.find((b) => b.type === 'tkhd');
    let trackId = 0;
    let tkWidth: number | undefined;
    let tkHeight: number | undefined;
    if (tkhd && tkhd.end - tkhd.payloadStart >= 16) {
      const version = buf[tkhd.payloadStart];
      if (version === 0 && tkhd.end - tkhd.payloadStart >= 16) {
        trackId = readUInt32BE(buf, tkhd.payloadStart + 12);
        if (tkhd.end - tkhd.payloadStart >= 84) {
          const w = readUInt32BE(buf, tkhd.payloadStart + 76) >>> 16;
          const h = readUInt32BE(buf, tkhd.payloadStart + 80) >>> 16;
          if (w > 0 && h > 0) {
            tkWidth = w;
            tkHeight = h;
          }
        }
      } else if (version === 1 && tkhd.end - tkhd.payloadStart >= 24) {
        trackId = readUInt32BE(buf, tkhd.payloadStart + 20);
        if (tkhd.end - tkhd.payloadStart >= 96) {
          const w = readUInt32BE(buf, tkhd.payloadStart + 88) >>> 16;
          const h = readUInt32BE(buf, tkhd.payloadStart + 92) >>> 16;
          if (w > 0 && h > 0) {
            tkWidth = w;
            tkHeight = h;
          }
        }
      }
    }

    const mdia = trakChildren.find((b) => b.type === 'mdia');
    if (!mdia) continue;
    const mdiaChildren = parseBoxesInRange(buf, mdia.payloadStart, mdia.end);

    const hdlr = mdiaChildren.find((b) => b.type === 'hdlr');
    let handlerType = '';
    if (hdlr && hdlr.end - hdlr.payloadStart >= 12) {
      handlerType = readAscii(buf, hdlr.payloadStart + 8, 4);
    }

    const mdhd = mdiaChildren.find((b) => b.type === 'mdhd');
    let timescale = 1;
    let duration = 0;
    if (mdhd && mdhd.end - mdhd.payloadStart >= 20) {
      const version = buf[mdhd.payloadStart];
      if (version === 0 && mdhd.end - mdhd.payloadStart >= 20) {
        timescale = readUInt32BE(buf, mdhd.payloadStart + 12) || 1;
        duration = readUInt32BE(buf, mdhd.payloadStart + 16);
      } else if (version === 1 && mdhd.end - mdhd.payloadStart >= 32) {
        timescale = readUInt32BE(buf, mdhd.payloadStart + 20) || 1;
        duration = readUInt64AsNumber(buf, mdhd.payloadStart + 24);
      }
    }

    const codecs: string[] = [];
    let channelCount: number | undefined;
    let sampleRate: number | undefined;
    const minf = mdiaChildren.find((b) => b.type === 'minf');
    if (minf) {
      const minfChildren = parseBoxesInRange(buf, minf.payloadStart, minf.end);
      const stbl = minfChildren.find((b) => b.type === 'stbl');
      if (stbl) {
        const stblChildren = parseBoxesInRange(buf, stbl.payloadStart, stbl.end);
        const stsd = stblChildren.find((b) => b.type === 'stsd');
        if (stsd && stsd.end - stsd.payloadStart >= 8) {
          const entryBoxes = parseBoxesInRange(buf, stsd.payloadStart + 8, stsd.end);
          for (const entry of entryBoxes) {
            if (entry.type) codecs.push(entry.type);
            if (handlerType === 'soun' && entry.end - entry.payloadStart >= 28 && !sampleRate) {
              const ch = readUInt16BE(buf, entry.payloadStart + 16);
              const sr = readUInt32BE(buf, entry.payloadStart + 24) >>> 16;
              if (ch > 0 && ch <= 16) channelCount = ch;
              if (sr >= 8000 && sr <= 192000) sampleRate = sr;
            }
          }
        }
      }
    }

    tracks.push({
      trackId,
      handlerType,
      codecs,
      timescale,
      duration,
      ...(handlerType === 'vide' && tkWidth && tkHeight ? { width: tkWidth, height: tkHeight } : {}),
      ...(handlerType === 'soun' && channelCount ? { channelCount } : {}),
      ...(handlerType === 'soun' && sampleRate ? { sampleRate } : {}),
    });
    if (handlerType === 'vide') {
      videoTrackIds.push(trackId);
      if (tkWidth && tkHeight && !primaryWidth) {
        primaryWidth = tkWidth;
        primaryHeight = tkHeight;
      }
      for (const c of codecs) if (!videoCodecs.includes(c)) videoCodecs.push(c);
    } else if (handlerType === 'soun') {
      audioTrackIds.push(trackId);
      if (channelCount && !primaryChannelCount) primaryChannelCount = channelCount;
      if (sampleRate && !primarySampleRate) primarySampleRate = sampleRate;
      for (const c of codecs) if (!audioCodecs.includes(c)) audioCodecs.push(c);
    }
  }

  const aspectRatio =
    primaryWidth && primaryHeight
      ? `${primaryWidth}x${primaryHeight} (${(primaryWidth / primaryHeight).toFixed(2)})`
      : null;
  const isVertical =
    primaryWidth && primaryHeight ? primaryHeight >= primaryWidth : null;

  return {
    valid: true,
    atomType: meta.atomType,
    majorBrand: meta.majorBrand,
    hasMoov: true,
    hasVideoTrack: videoTrackIds.length > 0,
    hasAudioTrack: audioTrackIds.length > 0,
    videoTrackIds,
    audioTrackIds,
    videoCodecs,
    audioCodecs,
    tracks,
    width: primaryWidth,
    height: primaryHeight,
    aspectRatio,
    isVertical,
    channelCount: primaryChannelCount,
    sampleRate: primarySampleRate,
    isFragmentedDash: meta.isFragmentedDash || Boolean(mvexBox),
    totalBytes: meta.totalBytes,
    durationSeconds: movieDurationSeconds,
    contentType: meta.contentType,
  };
}

/**
 * Reads at most `maxBytes` from a streaming Range response, immediately canceling
 * any remainder if an upstream server ignores `Range` and streams more than requested.
 */
async function readBoundedRangePrefix(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) {
    const ab = await res.arrayBuffer();
    return ab.byteLength > maxBytes ? new Uint8Array(ab.slice(0, maxBytes)) : new Uint8Array(ab);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let reachedDone = false;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) {
        reachedDone = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        chunks.push(value.subarray(0, maxBytes - total));
        total = maxBytes;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
    if (!reachedDone) {
      await reader.cancel().catch(() => {});
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    out.set(c, pos);
    pos += c.byteLength;
  }
  return out;
}

function buildTimeoutAbortSignal(timeoutMs: number): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`MP4 inspection request timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  return {
    signal: controller.signal,
    cleanup: () => clearTimeout(timer),
  };
}

function getNextStepTimeoutMs(
  deadlineMs: number | undefined,
  defaultTimeoutMs: number,
  minViableMs: number = 250
): number | null {
  if (typeof deadlineMs !== 'number') {
    return defaultTimeoutMs;
  }
  const remaining = deadlineMs - Date.now();
  if (remaining < minViableMs) {
    return null;
  }
  return Math.max(minViableMs, Math.min(defaultTimeoutMs, remaining));
}

/**
 * Inspects MP4 tracks and audio/video presence cleanly from a URL via bounded HTTP Range requests
 * (`<= 320 KB` RAM total, zero full-file downloads, works when `moov` is at head OR tail of the MP4).
 */
export async function inspectMp4TracksFromUrl(
  sourceVideoUrl: string,
  sourceHeaders?: Record<string, string>,
  options?: {
    allowAudio?: boolean;
    deadlineMs?: number;
    perRequestTimeoutMs?: number;
    fetchFn?: typeof fetch;
  }
): Promise<Mp4TrackInspectionResult> {
  const safeUrl = redactMediaUrl(sourceVideoUrl);
  const fetchFn = options?.fetchFn ?? fetch;
  const maxReqTimeout = Math.max(300, options?.perRequestTimeoutMs ?? 10000);
  const minViableBudgetMs = typeof options?.deadlineMs === 'number' ? 100 : 250;

  if (isInstagramWebpageUrl(sourceVideoUrl)) {
    return {
      valid: false,
      hasMoov: false,
      hasVideoTrack: false,
      hasAudioTrack: false,
      videoTrackIds: [],
      audioTrackIds: [],
      videoCodecs: [],
      audioCodecs: [],
      tracks: [],
      isFragmentedDash: false,
      error: `Rejected Instagram webpage URL (${safeUrl}).`,
    };
  }

  const invalidResult = (error: string): Mp4TrackInspectionResult => ({
    valid: false,
    hasMoov: false,
    hasVideoTrack: false,
    hasAudioTrack: false,
    videoTrackIds: [],
    audioTrackIds: [],
    videoCodecs: [],
    audioCodecs: [],
    tracks: [],
    isFragmentedDash: false,
    error,
  });

  const headTimeout = getNextStepTimeoutMs(options?.deadlineMs, maxReqTimeout, minViableBudgetMs);
  if (headTimeout === null) {
    return invalidResult(`MP4 inspection time budget exhausted before head probe for ${safeUrl}.`);
  }

  const headSignal = buildTimeoutAbortSignal(headTimeout);
  let headChunkRes: Response;
  try {
    headChunkRes = await safeFetchWithValidatedRedirects(
      sourceVideoUrl,
      {
        method: 'GET',
        headers: {
          ...(sourceHeaders || {}),
          Range: 'bytes=0-65535',
        },
        signal: headSignal.signal,
      },
      3,
      fetchFn
    );
  } catch (err) {
    if (err instanceof Error && /SSRF Security rejection/i.test(err.message)) {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    return invalidResult(`MP4 head probe failed for ${safeUrl}: ${msg}`);
  } finally {
    headSignal.cleanup();
  }

  if (!headChunkRes.ok) {
    return {
      valid: false,
      hasMoov: false,
      hasVideoTrack: false,
      hasAudioTrack: false,
      videoTrackIds: [],
      audioTrackIds: [],
      videoCodecs: [],
      audioCodecs: [],
      tracks: [],
      isFragmentedDash: false,
      error: `HTTP ${headChunkRes.status} inspecting MP4 stream ${safeUrl}.`,
    };
  }

  const contentType = headChunkRes.headers.get('content-type');
  const permittedType = options?.allowAudio
    ? isPermittedAudioContentType(contentType)
    : isPermittedVideoContentType(contentType);
  if (!permittedType) {
    return {
      valid: false,
      hasMoov: false,
      hasVideoTrack: false,
      hasAudioTrack: false,
      videoTrackIds: [],
      audioTrackIds: [],
      videoCodecs: [],
      audioCodecs: [],
      tracks: [],
      isFragmentedDash: false,
      contentType,
      error: `Invalid Content-Type "${contentType}" inspecting MP4 ${safeUrl}.`,
    };
  }

  const headBytes = await readBoundedRangePrefix(headChunkRes, 262144);
  const totalBytes =
    parseTotalBytesFromContentRange(headChunkRes.headers.get('content-range')) ||
    parseInt(headChunkRes.headers.get('content-length') || '0', 10) ||
    undefined;

  const firstInspection = inspectMp4TracksFromBytes(headBytes, { totalBytes, contentType });
  if (!firstInspection.valid || firstInspection.hasMoov) {
    return firstInspection;
  }

  // `moov` wasn't inside bytes 0..65535 (e.g. faststart=0 progressive MP4 with `moov` at tail after `mdat`).
  // Walk top-level box offsets up to where `moov` sits or inspect tail 256 KB.
  let offset = 0;
  let knownMoovOffset: number | null = null;
  let knownMoovSize = 262144;
  while (offset + 8 <= headBytes.byteLength) {
    const sz = readUInt32BE(headBytes, offset);
    const tp = readAscii(headBytes, offset + 4, 4);
    const headerSz = sz === 1 && offset + 16 <= headBytes.byteLength ? 16 : 8;
    const actualSz = sz === 1 && headerSz === 16 ? readUInt64AsNumber(headBytes, offset + 8) : sz;
    if (actualSz < headerSz) break;
    if (tp === 'moov') {
      knownMoovOffset = offset;
      knownMoovSize = Math.min(actualSz, 1024 * 1024);
      break;
    }
    offset += actualSz;
  }

  let budgetExhausted = false;

  if (knownMoovOffset === null && offset >= headBytes.byteLength && (!totalBytes || offset < totalBytes)) {
    // Jump sequentially up to 6 hops to discover `moov` box right after large `mdat`
    let hopOffset = offset;
    const hopCap = Math.min(8000, maxReqTimeout);
    for (let hop = 0; hop < 6 && (!totalBytes || hopOffset + 8 <= totalBytes); hop++) {
      const hopTimeout = getNextStepTimeoutMs(options?.deadlineMs, hopCap, minViableBudgetMs);
      if (hopTimeout === null) {
        budgetExhausted = true;
        break;
      }
      const hopSignal = buildTimeoutAbortSignal(hopTimeout);
      try {
        const hdrRes = await safeFetchWithValidatedRedirects(
          sourceVideoUrl,
          {
            method: 'GET',
            headers: {
              ...(sourceHeaders || {}),
              Range: `bytes=${hopOffset}-${hopOffset + 15}`,
            },
            signal: hopSignal.signal,
          },
          3,
          fetchFn
        );
        if (!hdrRes.ok) break;
        const h = await readBoundedRangePrefix(hdrRes, 1024);
        if (h.byteLength < 8) break;
        const sz = readUInt32BE(h, 0);
        const tp = readAscii(h, 4, 4);
        const actualSz = sz === 1 && h.byteLength >= 16 ? readUInt64AsNumber(h, 8) : sz;
        if (actualSz < 8) break;
        if (tp === 'moov') {
          knownMoovOffset = hopOffset;
          knownMoovSize = Math.min(actualSz, 1024 * 1024);
          break;
        }
        hopOffset += actualSz;
      } catch (err) {
        if (err instanceof Error && /SSRF Security rejection/i.test(err.message)) {
          throw err;
        }
        budgetExhausted = true;
        break;
      } finally {
        hopSignal.cleanup();
      }
    }
  }

  if (knownMoovOffset !== null) {
    const moovTimeout = getNextStepTimeoutMs(options?.deadlineMs, maxReqTimeout, minViableBudgetMs);
    if (moovTimeout === null) {
      return {
        ...firstInspection,
        error: firstInspection.error || 'MP4 inspection time budget exhausted before moov atom fetch.',
      };
    }
    const endByte = knownMoovOffset + knownMoovSize - 1;
    const moovSignal = buildTimeoutAbortSignal(moovTimeout);
    try {
      const moovRes = await safeFetchWithValidatedRedirects(
        sourceVideoUrl,
        {
          method: 'GET',
          headers: {
            ...(sourceHeaders || {}),
            Range: `bytes=${knownMoovOffset}-${endByte}`,
          },
          signal: moovSignal.signal,
        },
        3,
        fetchFn
      );
      if (moovRes.ok) {
        const moovBytes = await readBoundedRangePrefix(moovRes, 1048576);
        const boxes = parseBoxesInRange(moovBytes, 0, moovBytes.byteLength);
        const moovBox = boxes.find((b) => b.type === 'moov');
        if (moovBox && moovBox.end <= moovBytes.byteLength) {
          return parseMoovBoxResult(moovBytes, moovBox, {
            atomType: firstInspection.atomType || 'ftyp',
            majorBrand: firstInspection.majorBrand || 'mp42',
            isFragmentedDash: firstInspection.isFragmentedDash,
            totalBytes,
            contentType,
          });
        }
      }
    } catch (err) {
      if (err instanceof Error && /SSRF Security rejection/i.test(err.message)) {
        throw err;
      }
      return {
        ...firstInspection,
        error: err instanceof Error ? err.message : 'MP4 moov fetch failed.',
      };
    } finally {
      moovSignal.cleanup();
    }
  } else if (!budgetExhausted && totalBytes && totalBytes > headBytes.byteLength) {
    const tailTimeout = getNextStepTimeoutMs(options?.deadlineMs, maxReqTimeout, minViableBudgetMs);
    if (tailTimeout === null) {
      return {
        ...firstInspection,
        error: firstInspection.error || 'MP4 inspection time budget exhausted before tail scan.',
      };
    }
    const tailStart = Math.max(headBytes.byteLength, totalBytes - 262144);
    const tailSignal = buildTimeoutAbortSignal(tailTimeout);
    try {
      const tailRes = await safeFetchWithValidatedRedirects(
        sourceVideoUrl,
        {
          method: 'GET',
          headers: {
            ...(sourceHeaders || {}),
            Range: `bytes=${tailStart}-${totalBytes - 1}`,
          },
          signal: tailSignal.signal,
        },
        3,
        fetchFn
      );
      if (tailRes.ok) {
        const tailBytes = await readBoundedRangePrefix(tailRes, 1048576);
        // Scan tail buffer for valid 'moov' atom alignment
        for (let i = 0; i + 16 < tailBytes.byteLength; i++) {
          if (
            tailBytes[i + 4] === 0x6d && // 'm'
            tailBytes[i + 5] === 0x6f && // 'o'
            tailBytes[i + 6] === 0x6f && // 'o'
            tailBytes[i + 7] === 0x76 // 'v'
          ) {
            const candSize = readUInt32BE(tailBytes, i);
            if (candSize >= 16 && i + candSize <= tailBytes.byteLength) {
              const parsed = parseMoovBoxResult(
                tailBytes,
                {
                  type: 'moov',
                  start: i,
                  headerSize: 8,
                  size: candSize,
                  end: i + candSize,
                  payloadStart: i + 8,
                },
                {
                  atomType: firstInspection.atomType || 'ftyp',
                  majorBrand: firstInspection.majorBrand || 'mp42',
                  isFragmentedDash: firstInspection.isFragmentedDash,
                  totalBytes,
                  contentType,
                }
              );
              if (parsed.hasVideoTrack || parsed.hasAudioTrack) {
                return parsed;
              }
            }
          }
        }
      }
    } catch (err) {
      if (err instanceof Error && /SSRF Security rejection/i.test(err.message)) {
        throw err;
      }
      return {
        ...firstInspection,
        error: err instanceof Error ? err.message : 'MP4 tail scan failed.',
      };
    } finally {
      tailSignal.cleanup();
    }
  } else if (budgetExhausted) {
    return {
      ...firstInspection,
      error: firstInspection.error || 'MP4 inspection time budget exhausted during moov box discovery.',
    };
  }

  return firstInspection;
}

// -----------------------------------------------------------------------------
// PURE-TYPESCRIPT IN-MEMORY ISO BMFF DASH AUDIO + VIDEO MUXER
// -----------------------------------------------------------------------------

interface ParsedTrakInfo {
  trakBytes: Uint8Array;
  handlerType: string;
  timescale: number;
  trexBytes: Uint8Array | null;
  stblRawBytes: Uint8Array | null;
}

function patchTkhdTrackId(trakBuf: Uint8Array, newTrackId: number): Uint8Array {
  const out = trakBuf.slice();
  const rootBoxes = parseBoxesInRange(out, 0, out.byteLength);
  const root = rootBoxes[0];
  if (!root || root.type !== 'trak') return out;
  const children = parseBoxesInRange(out, root.payloadStart, root.end);
  const tkhd = children.find((c) => c.type === 'tkhd');
  if (tkhd && tkhd.end - tkhd.payloadStart >= 16) {
    const version = out[tkhd.payloadStart];
    const idOff = version === 1 ? tkhd.payloadStart + 20 : tkhd.payloadStart + 12;
    if (idOff + 4 <= tkhd.end) {
      writeUInt32BE(out, idOff, newTrackId);
    }
  }
  return out;
}

function patchTrexTrackId(trexBuf: Uint8Array, newTrackId: number): Uint8Array {
  const out = trexBuf.slice();
  const boxes = parseBoxesInRange(out, 0, out.byteLength);
  const box = boxes[0];
  if (box && box.type === 'trex' && box.end - box.payloadStart >= 8) {
    writeUInt32BE(out, box.payloadStart + 4, newTrackId);
  }
  return out;
}

function buildEmptyStblAudioTrak(trakBuf: Uint8Array, outTrackId: number): Uint8Array {
  const out = patchTkhdTrackId(trakBuf, outTrackId);
  const root = parseBoxesInRange(out, 0, out.byteLength)[0];
  if (!root) return out;
  const trakChildren = parseBoxesInRange(out, root.payloadStart, root.end);
  const rebuiltTrakChildren: Uint8Array[] = [];

  for (const ch of trakChildren) {
    if (ch.type !== 'mdia') {
      rebuiltTrakChildren.push(cloneBoxSlice(out, ch));
      continue;
    }
    const mdiaChildren = parseBoxesInRange(out, ch.payloadStart, ch.end);
    const rebuiltMdia: Uint8Array[] = [];
    for (const mc of mdiaChildren) {
      if (mc.type !== 'minf') {
        rebuiltMdia.push(cloneBoxSlice(out, mc));
        continue;
      }
      const minfChildren = parseBoxesInRange(out, mc.payloadStart, mc.end);
      const rebuiltMinf: Uint8Array[] = [];
      for (const mnc of minfChildren) {
        if (mnc.type !== 'stbl') {
          rebuiltMinf.push(cloneBoxSlice(out, mnc));
          continue;
        }
        const stblChildren = parseBoxesInRange(out, mnc.payloadStart, mnc.end);
        const stsd = stblChildren.find((s) => s.type === 'stsd');
        const emptyFullBox = (type: string) => {
          const p = new Uint8Array(8);
          return makeBox(type, [p]);
        };
        const stblParts: Uint8Array[] = [];
        if (stsd) stblParts.push(cloneBoxSlice(out, stsd));
        stblParts.push(emptyFullBox('stts'));
        stblParts.push(emptyFullBox('stsc'));
        stblParts.push(makeBox('stsz', [new Uint8Array(12)])); // version/flags(4) + sample_size(4) + sample_count(4)
        stblParts.push(emptyFullBox('stco'));
        rebuiltMinf.push(makeBox('stbl', stblParts));
      }
      rebuiltMdia.push(makeBox('minf', rebuiltMinf));
    }
    rebuiltTrakChildren.push(makeBox('mdia', rebuiltMdia));
  }

  return makeBox('trak', rebuiltTrakChildren);
}

function buildSingleFragmentFromProgressiveM4a(
  audioBuf: Uint8Array,
  stblOffset: number,
  stblEnd: number,
  trackId: number
): { moof: Uint8Array; mdat: Uint8Array; decodeSeconds: number } | null {
  const stblChildren = parseBoxesInRange(audioBuf, stblOffset, stblEnd);
  const stts = stblChildren.find((b) => b.type === 'stts');
  const stsz = stblChildren.find((b) => b.type === 'stsz');
  const stsc = stblChildren.find((b) => b.type === 'stsc');
  const stco = stblChildren.find((b) => b.type === 'stco');
  const co64 = stblChildren.find((b) => b.type === 'co64');

  if (!stts || !stsz || !stsc || (!stco && !co64)) return null;

  // Read stsz sample sizes
  const defaultSampleSize = readUInt32BE(audioBuf, stsz.payloadStart + 4);
  const sampleCount = readUInt32BE(audioBuf, stsz.payloadStart + 8);
  if (sampleCount === 0 || sampleCount > 500000) return null;

  const sampleSizes: number[] = [];
  for (let i = 0; i < sampleCount; i++) {
    if (defaultSampleSize > 0) {
      sampleSizes.push(defaultSampleSize);
    } else {
      const off = stsz.payloadStart + 12 + i * 4;
      if (off + 4 > stsz.end) break;
      sampleSizes.push(readUInt32BE(audioBuf, off));
    }
  }
  if (sampleSizes.length !== sampleCount) return null;

  // Read stts durations
  const sttsCount = readUInt32BE(audioBuf, stts.payloadStart + 4);
  const sampleDurations: number[] = [];
  for (let i = 0; i < sttsCount && sampleDurations.length < sampleCount; i++) {
    const off = stts.payloadStart + 8 + i * 8;
    const cnt = readUInt32BE(audioBuf, off);
    const delta = readUInt32BE(audioBuf, off + 4);
    for (let j = 0; j < cnt && sampleDurations.length < sampleCount; j++) {
      sampleDurations.push(delta);
    }
  }
  while (sampleDurations.length < sampleCount) sampleDurations.push(1024);

  // Read chunk offsets & stsc runs to collect contiguous audio sample bytes
  const chunkOffsets: number[] = [];
  if (stco) {
    const cnt = readUInt32BE(audioBuf, stco.payloadStart + 4);
    for (let i = 0; i < cnt; i++) {
      chunkOffsets.push(readUInt32BE(audioBuf, stco.payloadStart + 8 + i * 4));
    }
  } else if (co64) {
    const cnt = readUInt32BE(audioBuf, co64.payloadStart + 4);
    for (let i = 0; i < cnt; i++) {
      chunkOffsets.push(readUInt64AsNumber(audioBuf, co64.payloadStart + 8 + i * 8));
    }
  }

  const stscEntries: Array<{ firstChunk: number; samplesPerChunk: number }> = [];
  const stscCnt = readUInt32BE(audioBuf, stsc.payloadStart + 4);
  for (let i = 0; i < stscCnt; i++) {
    const off = stsc.payloadStart + 8 + i * 12;
    stscEntries.push({
      firstChunk: readUInt32BE(audioBuf, off),
      samplesPerChunk: readUInt32BE(audioBuf, off + 4),
    });
  }

  const sampleByteChunks: Uint8Array[] = [];
  let sampleIdx = 0;
  for (let cIdx = 0; cIdx < chunkOffsets.length && sampleIdx < sampleCount; cIdx++) {
    const oneBasedChunk = cIdx + 1;
    let spc = stscEntries[0]?.samplesPerChunk || sampleCount;
    for (const entry of stscEntries) {
      if (oneBasedChunk >= entry.firstChunk) spc = entry.samplesPerChunk;
      else break;
    }
    let cursor = chunkOffsets[cIdx];
    for (let k = 0; k < spc && sampleIdx < sampleCount; k++) {
      const sz = sampleSizes[sampleIdx++];
      if (cursor + sz > audioBuf.byteLength) return null;
      sampleByteChunks.push(audioBuf.subarray(cursor, cursor + sz));
      cursor += sz;
    }
  }

  const rawAudioData = concatChunks(sampleByteChunks);
  const mdat = makeBox('mdat', [rawAudioData]);

  const mfhdPayload = new Uint8Array(8);
  writeUInt32BE(mfhdPayload, 4, 1);
  const mfhd = makeBox('mfhd', [mfhdPayload]);

  // tfhd: flags = 0x020000 (default-base-is-moof)
  const tfhdPayload = new Uint8Array(8);
  writeUInt32BE(tfhdPayload, 0, 0x020000);
  writeUInt32BE(tfhdPayload, 4, trackId);
  const tfhd = makeBox('tfhd', [tfhdPayload]);

  // tfdt: version 1, baseMediaDecodeTime = 0
  const tfdtPayload = new Uint8Array(12);
  tfdtPayload[0] = 1;
  const tfdt = makeBox('tfdt', [tfdtPayload]);

  // trun: flags = 0x000301 (data-offset-present | sample-duration-present | sample-size-present)
  const trunFlags = 0x000301;
  const trunPayload = new Uint8Array(12 + sampleCount * 8);
  writeUInt32BE(trunPayload, 0, trunFlags);
  writeUInt32BE(trunPayload, 4, sampleCount);
  // data_offset at +8 will be patched right after measuring moof size!
  for (let i = 0; i < sampleCount; i++) {
    writeUInt32BE(trunPayload, 12 + i * 8, sampleDurations[i]);
    writeUInt32BE(trunPayload, 12 + i * 8 + 4, sampleSizes[i]);
  }
  const trun = makeBox('trun', [trunPayload]);
  const traf = makeBox('traf', [tfhd, tfdt, trun]);
  const moof = makeBox('moof', [mfhd, traf]);

  // Patch trun data_offset = moof.byteLength + 8 (points strictly into immediately following mdat payload)
  const moofParsed = parseBoxesInRange(moof, 0, moof.byteLength)[0];
  const moofChildren = parseBoxesInRange(moof, moofParsed.payloadStart, moofParsed.end);
  const trafBox = moofChildren.find((b) => b.type === 'traf')!;
  const trunBox = parseBoxesInRange(moof, trafBox.payloadStart, trafBox.end).find((b) => b.type === 'trun')!;
  writeUInt32BE(moof, trunBox.payloadStart + 8, moof.byteLength + 8);

  return { moof, mdat, decodeSeconds: 0 };
}

function extractMoovInfoForMux(buf: Uint8Array, expectedHandler: 'vide' | 'soun'): {
  ftyp: Uint8Array;
  mvhd: Uint8Array;
  track: ParsedTrakInfo;
  stblPayloadOffset: number | null;
  stblEndOffset: number | null;
} {
  const topBoxes = parseBoxesInRange(buf, 0, buf.byteLength);
  const ftypBox = topBoxes.find((b) => b.type === 'ftyp');
  const moovBox = topBoxes.find((b) => b.type === 'moov');
  if (!moovBox) {
    throw new Error(`Missing moov box in ${expectedHandler === 'vide' ? 'video' : 'audio'} MP4 stream.`);
  }

  const moovChildren = parseBoxesInRange(buf, moovBox.payloadStart, moovBox.end);
  const mvhdBox = moovChildren.find((b) => b.type === 'mvhd');
  if (!mvhdBox) {
    throw new Error(`Missing mvhd box in ${expectedHandler === 'vide' ? 'video' : 'audio'} MP4 stream.`);
  }

  const mvexBox = moovChildren.find((b) => b.type === 'mvex');
  const trexBoxes = mvexBox
    ? parseBoxesInRange(buf, mvexBox.payloadStart, mvexBox.end).filter((b) => b.type === 'trex')
    : [];

  let matchedTrak: ParsedBox | null = null;
  let matchedTrackId = 1;
  let matchedHandler = '';
  let matchedTimescale = 1;
  let matchedStbl: ParsedBox | null = null;

  for (const trak of moovChildren.filter((b) => b.type === 'trak')) {
    const children = parseBoxesInRange(buf, trak.payloadStart, trak.end);
    const tkhd = children.find((c) => c.type === 'tkhd');
    let tid = 1;
    if (tkhd) {
      const v = buf[tkhd.payloadStart];
      tid = readUInt32BE(buf, v === 1 ? tkhd.payloadStart + 20 : tkhd.payloadStart + 12);
    }
    const mdia = children.find((c) => c.type === 'mdia');
    if (!mdia) continue;
    const mdiaCh = parseBoxesInRange(buf, mdia.payloadStart, mdia.end);
    const hdlr = mdiaCh.find((c) => c.type === 'hdlr');
    const hType = hdlr ? readAscii(buf, hdlr.payloadStart + 8, 4) : '';
    const mdhd = mdiaCh.find((c) => c.type === 'mdhd');
    let ts = 1;
    if (mdhd) {
      const v = buf[mdhd.payloadStart];
      ts = readUInt32BE(buf, v === 1 ? mdhd.payloadStart + 20 : mdhd.payloadStart + 12) || 1;
    }
    const minf = mdiaCh.find((c) => c.type === 'minf');
    const stbl = minf ? parseBoxesInRange(buf, minf.payloadStart, minf.end).find((c) => c.type === 'stbl') || null : null;

    if (hType === expectedHandler) {
      matchedTrak = trak;
      matchedTrackId = tid;
      matchedHandler = hType;
      matchedTimescale = ts;
      matchedStbl = stbl;
      break;
    }
  }

  if (!matchedTrak) {
    throw new Error(`Input stream does not contain a "${expectedHandler}" track.`);
  }

  let matchedTrexBytes: Uint8Array | null = null;
  for (const t of trexBoxes) {
    const tid = readUInt32BE(buf, t.payloadStart + 4);
    if (tid === matchedTrackId || trexBoxes.length === 1) {
      matchedTrexBytes = cloneBoxSlice(buf, t);
      break;
    }
  }

  const defaultFtyp = makeBox('ftyp', [
    Uint8Array.from([
      0x69, 0x73, 0x6f, 0x36, // isom/iso6
      0x00, 0x00, 0x00, 0x01,
      0x69, 0x73, 0x6f, 0x36,
      0x6d, 0x70, 0x34, 0x31,
      0x64, 0x61, 0x73, 0x68,
    ]),
  ]);

  return {
    ftyp: ftypBox ? cloneBoxSlice(buf, ftypBox) : defaultFtyp,
    mvhd: cloneBoxSlice(buf, mvhdBox),
    track: {
      trakBytes: cloneBoxSlice(buf, matchedTrak),
      handlerType: matchedHandler,
      timescale: matchedTimescale,
      trexBytes: matchedTrexBytes,
      stblRawBytes: matchedStbl ? cloneBoxSlice(buf, matchedStbl) : null,
    },
    stblPayloadOffset: matchedStbl ? matchedStbl.payloadStart : null,
    stblEndOffset: matchedStbl ? matchedStbl.end : null,
  };
}

interface MediaFragmentPair {
  moof: Uint8Array;
  mdat: Uint8Array;
  targetTrackId: number;
  decodeSeconds: number;
  orderIndex: number;
}

function collectFragmentsFromFmp4(
  buf: Uint8Array,
  targetTrackId: number,
  timescale: number
): MediaFragmentPair[] {
  const topBoxes = parseBoxesInRange(buf, 0, buf.byteLength);
  const pairs: MediaFragmentPair[] = [];

  for (let i = 0; i < topBoxes.length; i++) {
    const b = topBoxes[i];
    if (b.type !== 'moof') continue;
    const next = topBoxes[i + 1];
    if (!next || next.type !== 'mdat') continue;

    const moofCopy = cloneBoxSlice(buf, b);
    const mdatCopy = cloneBoxSlice(buf, next);

    let decodeTime = 0;
    const moofParsed = parseBoxesInRange(moofCopy, 0, moofCopy.byteLength)[0];
    const moofCh = parseBoxesInRange(moofCopy, moofParsed.payloadStart, moofParsed.end);
    const traf = moofCh.find((c) => c.type === 'traf');
    if (traf) {
      const trafCh = parseBoxesInRange(moofCopy, traf.payloadStart, traf.end);
      const tfhd = trafCh.find((c) => c.type === 'tfhd');
      if (tfhd && tfhd.end - tfhd.payloadStart >= 8) {
        writeUInt32BE(moofCopy, tfhd.payloadStart + 4, targetTrackId);
      }
      const tfdt = trafCh.find((c) => c.type === 'tfdt');
      if (tfdt) {
        const v = moofCopy[tfdt.payloadStart];
        if (v === 1 && tfdt.end - tfdt.payloadStart >= 12) {
          decodeTime = readUInt64AsNumber(moofCopy, tfdt.payloadStart + 4);
        } else if (v === 0 && tfdt.end - tfdt.payloadStart >= 8) {
          decodeTime = readUInt32BE(moofCopy, tfdt.payloadStart + 4);
        }
      }
    }

    pairs.push({
      moof: moofCopy,
      mdat: mdatCopy,
      targetTrackId,
      decodeSeconds: timescale > 0 ? decodeTime / timescale : 0,
      orderIndex: pairs.length,
    });
  }

  return pairs;
}

function finalizeMoofOffsets(moof: Uint8Array, finalMoofOffset: number, seqNum: number): void {
  const moofRoot = parseBoxesInRange(moof, 0, moof.byteLength)[0];
  if (!moofRoot) return;
  const moofCh = parseBoxesInRange(moof, moofRoot.payloadStart, moofRoot.end);
  const mfhd = moofCh.find((c) => c.type === 'mfhd');
  if (mfhd && mfhd.end - mfhd.payloadStart >= 8) {
    writeUInt32BE(moof, mfhd.payloadStart + 4, seqNum);
  }
  const traf = moofCh.find((c) => c.type === 'traf');
  if (!traf) return;
  const trafCh = parseBoxesInRange(moof, traf.payloadStart, traf.end);
  const tfhd = trafCh.find((c) => c.type === 'tfhd');
  if (tfhd && tfhd.end - tfhd.payloadStart >= 8) {
    const flags = readUInt32BE(moof, tfhd.payloadStart) & 0x00ffffff;
    if ((flags & 0x000001) !== 0 && tfhd.end - tfhd.payloadStart >= 16) {
      writeBigUInt64BE(moof, tfhd.payloadStart + 8, BigInt(finalMoofOffset));
    } else if ((flags & 0x020000) === 0) {
      // Set default-base-is-moof (0x020000) so trun.data_offset resolves relative to moof start
      const verByte = moof[tfhd.payloadStart];
      writeUInt32BE(moof, tfhd.payloadStart, ((verByte & 0xff) << 24) | flags | 0x020000);
    }
  }
  const trun = trafCh.find((c) => c.type === 'trun');
  if (trun && trun.end - trun.payloadStart >= 12) {
    const trunFlags = readUInt32BE(moof, trun.payloadStart) & 0x00ffffff;
    if ((trunFlags & 0x000001) !== 0) {
      writeUInt32BE(moof, trun.payloadStart + 8, moof.byteLength + 8);
    }
  }
}

/**
 * Combines a DASH video-only fMP4 buffer and a DASH audio-only fMP4 (or `.m4a`) buffer cleanly in RAM
 * into one valid playable MP4 containing Track 1 (`vide`) + Track 2 (`soun`).
 */
export function muxDashVideoAndAudioMp4(videoBuf: Uint8Array, audioBuf: Uint8Array): Uint8Array {
  const vInfo = extractMoovInfoForMux(videoBuf, 'vide');
  const aInfo = extractMoovInfoForMux(audioBuf, 'soun');

  // Ensure mvhd.next_track_ID >= 3
  const mvhdCopy = vInfo.mvhd.slice();
  const mvhdBox = parseBoxesInRange(mvhdCopy, 0, mvhdCopy.byteLength)[0];
  if (mvhdBox) {
    const ver = mvhdCopy[mvhdBox.payloadStart];
    const nextTidOff = ver === 1 ? mvhdBox.payloadStart + 108 : mvhdBox.payloadStart + 96;
    if (nextTidOff + 4 <= mvhdCopy.byteLength) {
      const existingNext = readUInt32BE(mvhdCopy, nextTidOff);
      if (existingNext < 3) writeUInt32BE(mvhdCopy, nextTidOff, 3);
    }
  }

  const videoTrak = patchTkhdTrackId(vInfo.track.trakBytes, 1);

  const videoFragments = collectFragmentsFromFmp4(videoBuf, 1, vInfo.track.timescale);
  if (videoFragments.length === 0) {
    throw new Error('Video DASH stream contains 0 moof+mdat fragments; cannot mux split DASH tracks in RAM.');
  }

  let audioFragments = collectFragmentsFromFmp4(audioBuf, 2, aInfo.track.timescale);
  let audioTrak: Uint8Array;
  if (audioFragments.length > 0) {
    audioTrak = patchTkhdTrackId(aInfo.track.trakBytes, 2);
  } else if (aInfo.stblPayloadOffset !== null && aInfo.stblEndOffset !== null) {
    const converted = buildSingleFragmentFromProgressiveM4a(
      audioBuf,
      aInfo.stblPayloadOffset,
      aInfo.stblEndOffset,
      2
    );
    if (!converted) {
      throw new Error('Failed converting progressive M4A audio stream into fragmented audio samples.');
    }
    audioFragments = [{ ...converted, targetTrackId: 2, orderIndex: 0 }];
    audioTrak = buildEmptyStblAudioTrak(aInfo.track.trakBytes, 2);
  } else {
    throw new Error('Audio stream contains neither DASH fMP4 fragments nor progressive M4A sample table.');
  }

  const makeDefaultTrex = (trackId: number) => {
    const p = new Uint8Array(20);
    writeUInt32BE(p, 4, trackId); // track_ID
    writeUInt32BE(p, 8, 1); // default_sample_description_index = 1
    return makeBox('trex', [p]);
  };

  const videoTrex = vInfo.track.trexBytes
    ? patchTrexTrackId(vInfo.track.trexBytes, 1)
    : makeDefaultTrex(1);
  const audioTrex = aInfo.track.trexBytes
    ? patchTrexTrackId(aInfo.track.trexBytes, 2)
    : makeDefaultTrex(2);

  const mvexBox = makeBox('mvex', [videoTrex, audioTrex]);
  const combinedMoov = makeBox('moov', [mvhdCopy, videoTrak, audioTrak, mvexBox]);

  // Interleave video & audio fragments sorted deterministically by decode time
  const allFragments = [...videoFragments, ...audioFragments].sort((a, b) => {
    if (Math.abs(a.decodeSeconds - b.decodeSeconds) > 0.0001) {
      return a.decodeSeconds - b.decodeSeconds;
    }
    if (a.targetTrackId !== b.targetTrackId) {
      return a.targetTrackId - b.targetTrackId;
    }
    return a.orderIndex - b.orderIndex;
  });

  const prefixBytes = concatChunks([vInfo.ftyp, combinedMoov]);
  let cursor = prefixBytes.byteLength;
  const outputChunks: Uint8Array[] = [prefixBytes];

  for (let i = 0; i < allFragments.length; i++) {
    const frag = allFragments[i];
    finalizeMoofOffsets(frag.moof, cursor, i + 1);
    outputChunks.push(frag.moof, frag.mdat);
    cursor += frag.moof.byteLength + frag.mdat.byteLength;
  }

  const muxed = concatChunks(outputChunks);
  const verification = inspectMp4TracksFromBytes(muxed, { totalBytes: muxed.byteLength });
  if (!verification.valid || !verification.hasMoov || !verification.hasVideoTrack || !verification.hasAudioTrack) {
    throw new Error(
      `Muxed MP4 integrity check failed (valid=${verification.valid}, video=${verification.hasVideoTrack}, audio=${verification.hasAudioTrack}).`
    );
  }

  return muxed;
}
