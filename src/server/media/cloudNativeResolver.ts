/**
 * Cloud-native Instagram Reel media resolvers for Cloudflare Workers & Node.js.
 * Zero child_process, zero yt-dlp binaries, zero local disk writes, zero signed URL logging.
 */

import { resolveSafeFetch } from '@/lib/security';
import type { IMediaProvider, MediaResolutionResult } from './MediaResolver';
import {
  extractSignedUrlExpiryIso,
  isInstagramWebpageUrl,
  isValidPublicMediaUrl,
  MAX_PERMITTED_HTML_BYTES,
  readBoundedText,
  redactMediaUrl,
} from './streamValidation';
import { validateInstagramDestinationUrl } from '../monitoring/adapter';
import {
  inspectMetaUrlCodecTag,
  inspectMp4TracksFromUrl,
  parseDashManifestXml,
} from './mp4Inspector';
import {
  canExecutePublicCircuitD1,
  parseRetryAfterHeader,
  publicResolverCircuitBreaker,
  recordPublicCircuitFailureD1,
  recordPublicCircuitSuccessD1,
  throttleResolverRequest,
  coordinateGlobalInstagramRequest,
  releaseGlobalInstagramSlot,
} from './rateLimiter';

interface PublicHttpResponse {
  status: number;
  url: string;
  setCookies: string[];
  body: string;
  truncated?: boolean;
  bytesRead?: number;
  retryAfterSeconds?: number;
}

const PUBLIC_WEB_HEADERS: Record<string, string> = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-us,en;q=0.5',
  'Sec-Fetch-Mode': 'navigate',
};

function isCloudflareWorkerRuntime(): boolean {
  return (
    typeof (globalThis as Record<string, unknown>).WebSocketPair !== 'undefined' ||
    typeof process === 'undefined' ||
    Boolean(process.env.CF_PAGES) ||
    Boolean(process.env.CLOUDFLARE_WORKER)
  );
}

/**
 * Performs an HTTPS GET using node:https (HTTP/1.1) in Node runtimes, or native fetch()
 * in Cloudflare Workers / Edge runtimes, returning status, final URL, Set-Cookie headers, and body.
 */
async function performPublicHttpsGet(
  targetUrl: string,
  extraHeaders?: Record<string, string>,
  timeoutMs: number = 12000,
  externalSignal?: AbortSignal,
  fetchFn?: typeof fetch
): Promise<PublicHttpResponse> {
  const safeFetch = resolveSafeFetch(fetchFn);
  if (externalSignal?.aborted) {
    throw new Error('[ABORT] Outbound request cancelled before dispatch: ' + (externalSignal.reason || 'aborted'));
  }
  const headers: Record<string, string> = {
    ...PUBLIC_WEB_HEADERS,
    ...(extraHeaders || {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  if (externalSignal) {
    externalSignal.addEventListener('abort', () => {
      controller.abort(externalSignal.reason);
    });
  }
  try {
    let currentUrl = targetUrl;
    let res: Response | null = null;
    for (let hop = 0; hop <= 3; hop++) {
      const urlCheck = validateInstagramDestinationUrl(currentUrl);
      if (!urlCheck.isValid) {
        throw new Error(`SSRF Security rejection: ${urlCheck.error || 'Unsafe Instagram URL'}`);
      }
      const attemptRes = await safeFetch(currentUrl, {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: controller.signal,
      });
      if (attemptRes.status >= 300 && attemptRes.status < 400) {
        const location = attemptRes.headers.get('location');
        if (!location || hop === 3) {
          res = attemptRes;
          break;
        }
        currentUrl = new URL(location, currentUrl).toString();
        continue;
      }
      res = attemptRes;
      break;
    }

    if (!res) {
      throw new Error('Failed to resolve public Instagram HTTP response.');
    }

    const finalUrl = res.url || currentUrl;
    const setCookies: string[] = [];
    const headersWithGetSetCookie = res.headers as Headers & {
      getSetCookie?: () => string[];
    };
    if (typeof headersWithGetSetCookie.getSetCookie === 'function') {
      setCookies.push(...headersWithGetSetCookie.getSetCookie());
    } else {
      const single = res.headers.get('set-cookie');
      if (single) setCookies.push(single);
    }

    const bounded = await readBoundedText(res, MAX_PERMITTED_HTML_BYTES);
    const retryAfterHeader = res.headers.get('retry-after');
    return {
      status: res.status,
      url: finalUrl,
      setCookies,
      body: bounded.text,
      truncated: bounded.truncated,
      bytesRead: bounded.bytesRead,
      retryAfterSeconds: parseRetryAfterHeader(retryAfterHeader),
    };
  } finally {
    clearTimeout(timer);
  }
}

function findNestedKey(obj: unknown, key: string): Record<string, unknown> | null {
  if (!obj || typeof obj !== 'object') return null;
  if (!Array.isArray(obj)) {
    const record = obj as Record<string, unknown>;
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      const val = record[key];
      if (val && typeof val === 'object' && !Array.isArray(val)) {
        return val as Record<string, unknown>;
      }
    }
    for (const k of Object.keys(record)) {
      const nested = findNestedKey(record[k], key);
      if (nested) return nested;
    }
  } else {
    for (const item of obj) {
      const nested = findNestedKey(item, key);
      if (nested) return nested;
    }
  }
  return null;
}

function decodeEfgDurationSeconds(mediaUrl: string): number | undefined {
  try {
    const parsed = new URL(mediaUrl);
    const efgRaw = parsed.searchParams.get('efg');
    if (!efgRaw) return undefined;
    const decodedStr =
      typeof Buffer !== 'undefined'
        ? Buffer.from(efgRaw, 'base64').toString('utf8')
        : atob(efgRaw);
    const efg = JSON.parse(decodedStr) as { duration_s?: number };
    return typeof efg.duration_s === 'number' && efg.duration_s > 0
      ? efg.duration_s
      : undefined;
  } catch {
    return undefined;
  }
}

interface PolarisVideoVersion {
  url?: string;
  width?: number;
  height?: number;
  type?: number;
}

export interface PolarisParsedMedia {
  shortcode: string;
  username?: string;
  caption?: string;
  mediaUrl?: string;
  audioUrl?: string;
  videoCandidates?: string[];
  audioCandidates?: string[];
  thumbnailUrl?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  mediaExpiresAt?: string | null;
  isAgeRestricted?: boolean;
  isLoginGated?: boolean;
  gatingRuling?: {
    gatingType?: number;
    title?: string;
    description?: string;
  };
}

/**
 * Extracts structured Reel metadata and direct Meta CDN MP4 URL from public
 * Instagram `<script type="application/json" data-sjs>` payloads.
 * Inspects explicit gating rulings for age restrictions and session requirements.
 */
export function parsePublicPolarisMediaFromHtml(
  html: string,
  expectedShortcode: string
): PolarisParsedMedia | null {
  if (!html || !html.includes('xig_polaris_media')) return null;

  const scriptRegex =
    /<script[^>]*type="application\/json"[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;

  while ((match = scriptRegex.exec(html)) !== null) {
    const scriptBody = match[1];
    if (!scriptBody.includes('xig_polaris_media')) continue;

    try {
      const parsed: unknown = JSON.parse(scriptBody);
      const polarisMedia = findNestedKey(parsed, 'xig_polaris_media');
      if (!polarisMedia) continue;

      const codeFromPolaris =
        typeof polarisMedia.code === 'string'
          ? polarisMedia.code
          : typeof (polarisMedia.if_not_gated_logged_out as Record<string, unknown> | undefined)?.code === 'string'
          ? ((polarisMedia.if_not_gated_logged_out as Record<string, unknown>).code as string)
          : undefined;

      const resolvedCode = codeFromPolaris || expectedShortcode;
      if (resolvedCode !== expectedShortcode) {
        continue;
      }

      // 1. Explicit Gating Ruling Detection (e.g. gating_type: 3 for Age-Restricted Content)
      const gatingRuling = polarisMedia.gating_ruling as {
        gating_type?: number;
        title?: string;
        description?: string;
      } | undefined;

      if (gatingRuling) {
        const isAge =
          gatingRuling.gating_type === 3 ||
          (typeof gatingRuling.title === 'string' && /age/i.test(gatingRuling.title)) ||
          (typeof gatingRuling.description === 'string' && /age/i.test(gatingRuling.description));

        if (isAge || polarisMedia.if_not_gated_logged_out === null) {
          return {
            shortcode: resolvedCode,
            isAgeRestricted: isAge,
            isLoginGated: !isAge,
            gatingRuling: {
              gatingType: gatingRuling.gating_type,
              title: gatingRuling.title,
              description: gatingRuling.description,
            },
          };
        }
      }

      const productInfo = polarisMedia.if_not_gated_logged_out as
        | Record<string, unknown>
        | undefined;
      if (!productInfo || typeof productInfo !== 'object') continue;

      const dashManifest =
        (typeof productInfo.video_dash_manifest === 'string' && productInfo.video_dash_manifest) ||
        (typeof polarisMedia.video_dash_manifest === 'string' && polarisMedia.video_dash_manifest) ||
        null;
      const parsedDash = parseDashManifestXml(dashManifest);

      const versions = Array.isArray(productInfo.video_versions)
        ? (productInfo.video_versions as PolarisVideoVersion[])
        : [];
      const validVersions = versions.filter(
        (v): v is Required<Pick<PolarisVideoVersion, 'url'>> & PolarisVideoVersion =>
          typeof v.url === 'string' &&
          v.url.startsWith('https://') &&
          !isInstagramWebpageUrl(v.url) &&
          isValidPublicMediaUrl(v.url).isValid
      );

      // Append DASH video candidates if video_versions is empty or fallback needed
      const candidatePool: Array<Required<Pick<PolarisVideoVersion, 'url'>> & PolarisVideoVersion> = [...validVersions];
      for (const dv of parsedDash.videoCandidates) {
        if (!candidatePool.some((c) => c.url === dv.url)) {
          candidatePool.push({ url: dv.url, width: dv.width, height: dv.height });
        }
      }
      if (candidatePool.length === 0) continue;

      // Strictly prioritize progressive muxed MP4 streams (non-dash_) over DASH video-only tracks, then resolution
      candidatePool.sort((a, b) => {
        const aDash = inspectMetaUrlCodecTag(a.url).isDashVideoOnly ? 1 : 0;
        const bDash = inspectMetaUrlCodecTag(b.url).isDashVideoOnly ? 1 : 0;
        if (aDash !== bDash) return aDash - bDash;
        return (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0);
      });
      const best = candidatePool[0];
      const videoCandidates = candidatePool.map((c) => c.url);
      const audioCandidates = parsedDash.audioCandidates.map((c) => c.url);

      const user = productInfo.user as { username?: string } | undefined;
      const captionObj = productInfo.caption as { text?: string } | undefined;
      const imageVersions = productInfo.image_versions2 as
        | { candidates?: Array<{ url?: string }> }
        | undefined;
      const rawDuration =
        typeof productInfo.video_duration === 'number'
          ? productInfo.video_duration
          : decodeEfgDurationSeconds(best.url);

      return {
        shortcode: resolvedCode,
        username: user?.username || undefined,
        caption: captionObj?.text || undefined,
        mediaUrl: best.url,
        audioUrl: audioCandidates[0],
        videoCandidates,
        audioCandidates,
        thumbnailUrl: imageVersions?.candidates?.[0]?.url || undefined,
        durationSeconds: rawDuration,
        width: best.width,
        height: best.height,
        mediaExpiresAt: extractSignedUrlExpiryIso(best.url),
      };
    } catch {
      // Continue scanning scripts
    }
  }

  return null;
}

/**
 * Provider: Cloud-Native Public Instagram Reel Resolver
 * Uses standard logged-out public HTTPS requests only (no login/CAPTCHA bypass, no child_process).
 */
export class CloudNativePublicReelProvider implements IMediaProvider {
  readonly providerName = 'PUBLIC_IG_NATIVE';

  canResolve(
    _url: string,
    options?: {
      directVideoUrl?: string;
      driveFileId?: string;
      sandbox?: boolean;
      disablePublicNative?: boolean;
    }
  ): boolean {
    if (options?.directVideoUrl || options?.driveFileId || options?.sandbox) return false;
    if (options?.disablePublicNative) return false;
    return true;
  }

  async resolve(
    _url: string,
    shortcode: string,
    options?: {
      caption?: string;
      username?: string;
      sandbox?: boolean;
      queueContext?: { itemId: string; leaseToken: string };
      fetchFn?: typeof fetch;
    }
  ): Promise<MediaResolutionResult> {
    const canonicalUrl = `https://www.instagram.com/reel/${shortcode}/`;
    const fetchImpl = options?.fetchFn || fetch;

    // 1. D1 + isolate Circuit Breaker check to protect upstream against repeated failures
    const cbCheck = await canExecutePublicCircuitD1();
    if (!cbCheck.allowed) {
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: this.providerName,
        status: 'RESOLVER_UNAVAILABLE',
        reason:
          cbCheck.reason ||
          'Public resolver circuit breaker is active due to upstream access restrictions.',
        retryAfterSeconds: cbCheck.retryAfterSeconds,
        requiresManualMedia: true,
      };
    }

    // 2. Globally coordinated request pacing across all Cloudflare Worker isolates via D1 (Phase 10.3)
    const coordination = await coordinateGlobalInstagramRequest(undefined, options?.queueContext);
    if (!coordination.allowed) {
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: this.providerName,
        status: coordination.error?.includes('Circuit breaker') ? 'RATE_LIMITED' : 'RESOLVER_UNAVAILABLE',
        reason: `D1 Global Coordinator blocked outbound Instagram request (fail-closed): ${coordination.error || 'unauthorized'}`,
        requiresManualMedia: false,
      };
    }

    const lockController = coordination.controller;
    if (lockController) {
      lockController.startHeartbeat(5000);
    }

    try {
      // 3. Obtain anonymous public session cookies from Instagram landing page
      const initRes = await performPublicHttpsGet('https://www.instagram.com/', undefined, 10000, undefined, fetchImpl);
      if (initRes.status === 429) {
        await recordPublicCircuitFailureD1(
          'RATE_LIMITED',
          initRes.retryAfterSeconds,
          'HTTP 429 Rate Limit on landing page'
        );
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'RATE_LIMITED',
          reason: 'Public Instagram landing endpoint returned HTTP 429 Rate Limit. Backing off before further requests.',
          retryAfterSeconds: initRes.retryAfterSeconds,
          requiresManualMedia: false,
        };
      }
      if (initRes.url.includes('/accounts/login') || initRes.status === 401 || initRes.status === 403) {
        await recordPublicCircuitFailureD1(
          'LOGIN_GATED',
          undefined,
          `HTTP ${initRes.status} Login Gate on landing page`
        );
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'LOGIN_GATED',
          reason: `Instagram redirected unauthenticated direct access to login (HTTP ${initRes.status}). Eligible for configured Apify fallback.`,
          requiresManualMedia: true,
        };
      }
      const cookieHeader = initRes.setCookies
        .map((c) => c.split(';')[0].trim())
        .filter(Boolean)
        .join('; ');

      // 4. Fetch public post page /p/{shortcode}
      const postRes = await performPublicHttpsGet(
        `https://www.instagram.com/p/${shortcode}`,
        cookieHeader ? { Cookie: cookieHeader } : undefined,
        12000,
        undefined,
        fetchImpl
      );

      // 5. Handle HTTP 404 (Media Not Found)
      if (postRes.status === 404) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'MEDIA_NOT_FOUND',
          reason: `Instagram Reel #${shortcode} not found (HTTP 404).`,
          requiresManualMedia: false,
        };
      }

      // 6. Handle HTTP 429 (Rate Limited with Retry-After)
      if (postRes.status === 429) {
        await recordPublicCircuitFailureD1(
          'RATE_LIMITED',
          postRes.retryAfterSeconds,
          'HTTP 429 Rate Limit'
        );
        const retryMsg = postRes.retryAfterSeconds
          ? ` (Retry-After: ${postRes.retryAfterSeconds}s)`
          : '';
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'RATE_LIMITED',
          reason: `Public Instagram endpoint returned HTTP 429 Rate Limit${retryMsg}. Backing off to respect Instagram limits.`,
          retryAfterSeconds: postRes.retryAfterSeconds,
          requiresManualMedia: false,
        };
      }

      // 7. Handle Login Gates / Access Restrictions (401, 403, /accounts/login)
      if (
        postRes.url.includes('/accounts/login') ||
        postRes.status === 401 ||
        postRes.status === 403
      ) {
        await recordPublicCircuitFailureD1(
          'LOGIN_GATED',
          undefined,
          `HTTP ${postRes.status} Login Gate`
        );
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'LOGIN_GATED',
          reason: `Instagram requires session authentication to access this Reel (HTTP ${postRes.status}). Please provide a creator-authorized direct media link or original video file.`,
          requiresManualMedia: true,
        };
      }

      // 8. Parse public Polaris media or explicit gating rulings
      const extracted = parsePublicPolarisMediaFromHtml(postRes.body, shortcode);
      if (!extracted) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'WAITING_FOR_AUTHORIZED_MEDIA',
          reason: postRes.truncated
            ? `Public Instagram HTML exceeded 2 MiB safety cap and was safely truncated before video metadata could be parsed.`
            : 'Direct unauthenticated Instagram request did not return video metadata (login-gated or edge shell response; account privacy may still be public).',
          requiresManualMedia: false,
        };
      }

      // 8a. Handle explicit Age-Restricted content
      if (extracted.isAgeRestricted) {
        return {
          success: false,
          shortcode: extracted.shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'AGE_RESTRICTED',
          reason: `Instagram requires an eligible authenticated session to access this age-restricted media. Please provide a creator-authorized direct media link or original video file.`,
          gatingRuling: extracted.gatingRuling,
          requiresManualMedia: true,
        };
      }

      // 8b. Handle explicit Login-Gated content
      if (extracted.isLoginGated) {
        return {
          success: false,
          shortcode: extracted.shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'LOGIN_GATED',
          reason: `Instagram requires an eligible authenticated session to access this media. Please provide a creator-authorized direct media link or original video file.`,
          gatingRuling: extracted.gatingRuling,
          requiresManualMedia: true,
        };
      }

      if (!extracted.mediaUrl) {
        return {
          success: false,
          shortcode: extracted.shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'WAITING_FOR_AUTHORIZED_MEDIA',
          reason:
            'Public Instagram HTML did not include direct video stream URLs. Please provide creator-authorized direct media link or original video file.',
          requiresManualMedia: true,
        };
      }

      // 8c. Verify MP4 audio+video tracks across candidates when stream is reachable
      const vCandidates = extracted.videoCandidates && extracted.videoCandidates.length > 0
        ? extracted.videoCandidates
        : [extracted.mediaUrl];
      const aCandidates = extracted.audioCandidates || (extracted.audioUrl ? [extracted.audioUrl] : []);

      let chosenVideoUrl = extracted.mediaUrl;
      let chosenAudioUrl: string | undefined = undefined;
      let hasConfirmedAudio = false;
      let videoOnlySawMoov = false;
      let inspectedVideoCodecs: string[] = [];
      let inspectedAudioCodecs: string[] = [];

      for (const candidateUrl of vCandidates) {
        try {
          const trackInfo = await inspectMp4TracksFromUrl(candidateUrl);
          if (trackInfo.hasMoov) {
            if (trackInfo.hasVideoTrack && trackInfo.hasAudioTrack) {
              chosenVideoUrl = candidateUrl;
              chosenAudioUrl = undefined;
              hasConfirmedAudio = true;
              inspectedVideoCodecs = trackInfo.videoCodecs;
              inspectedAudioCodecs = trackInfo.audioCodecs;
              break;
            }
            if (trackInfo.hasVideoTrack && !trackInfo.hasAudioTrack) {
              videoOnlySawMoov = true;
              inspectedVideoCodecs = trackInfo.videoCodecs;
            }
          } else {
            chosenVideoUrl = candidateUrl;
            break;
          }
        } catch {
          // Network/mock issue on probe -> preserve primary URL
          break;
        }
      }

      if (videoOnlySawMoov && !hasConfirmedAudio) {
        for (const aCand of aCandidates) {
          try {
            const aTrack = await inspectMp4TracksFromUrl(aCand, undefined, { allowAudio: true });
            if (!aTrack.hasMoov || aTrack.hasAudioTrack) {
              chosenAudioUrl = aCand;
              hasConfirmedAudio = true;
              inspectedAudioCodecs = aTrack.audioCodecs;
              break;
            }
          } catch {}
        }
        if (!chosenAudioUrl) {
          return {
            success: false,
            shortcode: extracted.shortcode,
            canonicalUrl,
            provider: this.providerName,
            status: 'MEDIA_MISSING_AUDIO',
            reason: `Public Instagram stream contains video (${inspectedVideoCodecs.join(',') || 'vide'}) without an audio track.`,
            requiresManualMedia: true,
          };
        }
      }

      await recordPublicCircuitSuccessD1();

      return {
        success: true,
        shortcode: extracted.shortcode,
        canonicalUrl,
        provider: this.providerName,
        mediaUrl: chosenVideoUrl,
        audioUrl: chosenAudioUrl,
        hasAudioTrack: hasConfirmedAudio || undefined,
        videoCodecs: inspectedVideoCodecs.length > 0 ? inspectedVideoCodecs : undefined,
        audioCodecs: inspectedAudioCodecs.length > 0 ? inspectedAudioCodecs : undefined,
        caption: options?.caption || extracted.caption || `Instagram Reel #${shortcode}`,
        username: extracted.username || options?.username || 'creator',
        thumbnailUrl: extracted.thumbnailUrl,
        durationSeconds: extracted.durationSeconds,
        width: extracted.width,
        height: extracted.height,
        mimeType: 'video/mp4',
        mediaExpiresAt: extractSignedUrlExpiryIso(chosenVideoUrl) || extracted.mediaExpiresAt || undefined,
        status: 'MEDIA_AVAILABLE',
        reason: `Resolved public Reel stream automatically via ${this.providerName} (${redactMediaUrl(chosenVideoUrl)}${chosenAudioUrl ? ' + DASH audio track' : ''}).`,
        requiresManualMedia: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: this.providerName,
        status: 'ERROR',
        reason: `Cloud-native public Reel resolution failed: ${msg}`,
        requiresManualMedia: false,
      };
    } finally {
      if (lockController) {
        await lockController.release();
      } else if (coordination.dispatchToken) {
        await releaseGlobalInstagramSlot(coordination.dispatchToken);
      }
    }
  }
}

/**
 * Provider: Authenticated External Cloud Resolver Service (HTTPS service-to-service).
 * Configured via MEDIA_RESOLVER_URL and optional MEDIA_RESOLVER_TOKEN secrets.
 *
 * Phase 10 Architecture Note:
 * - Integration Interface: POST ${MEDIA_RESOLVER_URL}/resolve
 *   Request Body: { "reelUrl": string, "shortcode": string }
 *   Response JSON: { "mediaUrl": string, "durationSeconds"?: number, "caption"?: string, "username"?: string }
 * - Configuration Requirement: Set MEDIA_RESOLVER_URL in Cloudflare Worker secrets.
 * - Free-Tier & Policy Compliance: No remote service is deployed in this phase. Do not assume
 *   any third-party hosting (Render, Railway, Koyeb) provides permanently free compute.
 *   Never introduce paid services or fallbacks.
 */
export class ExternalCloudResolverProvider implements IMediaProvider {
  readonly providerName = 'EXTERNAL_CLOUD_RESOLVER';

  private getEndpoint(): { url: string; token?: string } | null {
    const rawUrl = process.env.MEDIA_RESOLVER_URL?.trim();
    if (!rawUrl) return null;
    const isLocalDev =
      process.env.NODE_ENV !== 'production' &&
      (rawUrl.startsWith('http://localhost') || rawUrl.startsWith('http://127.0.0.1'));
    if (!rawUrl.startsWith('https://') && !isLocalDev) return null;
    const token = process.env.MEDIA_RESOLVER_TOKEN?.trim();
    return { url: rawUrl.replace(/\/+$/, ''), token };
  }

  canResolve(
    _url: string,
    options?: { directVideoUrl?: string; driveFileId?: string; sandbox?: boolean }
  ): boolean {
    if (options?.directVideoUrl || options?.driveFileId || options?.sandbox) return false;
    return this.getEndpoint() !== null;
  }

  async resolve(
    _url: string,
    shortcode: string,
    options?: { caption?: string; username?: string }
  ): Promise<MediaResolutionResult> {
    const canonicalUrl = `https://www.instagram.com/reel/${shortcode}/`;
    const cfg = this.getEndpoint();
    if (!cfg) {
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: this.providerName,
        status: 'WAITING_FOR_AUTHORIZED_MEDIA',
        reason: 'External cloud resolver endpoint is not configured.',
        requiresManualMedia: false,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 25000);
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'application/json',
      };
      if (cfg.token) {
        headers.Authorization = `Bearer ${cfg.token}`;
      }

      const res = await fetch(`${cfg.url}/resolve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reelUrl: canonicalUrl, shortcode }),
        signal: controller.signal,
      });

      if (!res.ok) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: res.status === 404 ? 'NOT_FOUND' : 'ERROR',
          reason: `External cloud resolver returned HTTP ${res.status}.`,
          requiresManualMedia: false,
        };
      }

      const data = (await res.json()) as {
        shortcode?: string;
        creatorHandle?: string;
        username?: string;
        caption?: string;
        mediaUrl?: string;
        thumbnailUrl?: string;
        mimeType?: string;
        durationSeconds?: number;
        width?: number;
        height?: number;
        mediaExpiresAt?: string;
        sizeBytes?: number;
      };

      if (data.shortcode && data.shortcode !== shortcode) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'ERROR',
          reason: `External resolver shortcode mismatch (expected ${shortcode}, got ${data.shortcode}).`,
          requiresManualMedia: false,
        };
      }

      if (
        !data.mediaUrl ||
        isInstagramWebpageUrl(data.mediaUrl) ||
        !isValidPublicMediaUrl(data.mediaUrl).isValid
      ) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: this.providerName,
          status: 'ERROR',
          reason: 'External cloud resolver did not return a valid HTTPS direct MP4 media URL.',
          requiresManualMedia: false,
        };
      }

      return {
        success: true,
        shortcode,
        canonicalUrl,
        provider: this.providerName,
        mediaUrl: data.mediaUrl,
        caption: options?.caption || data.caption || `Instagram Reel #${shortcode}`,
        username: data.creatorHandle || data.username || options?.username || 'creator',
        thumbnailUrl: data.thumbnailUrl,
        mimeType: data.mimeType || 'video/mp4',
        durationSeconds: data.durationSeconds,
        width: data.width,
        height: data.height,
        sizeBytes: data.sizeBytes,
        mediaExpiresAt: data.mediaExpiresAt || extractSignedUrlExpiryIso(data.mediaUrl) || undefined,
        status: 'MEDIA_AVAILABLE',
        reason: `Resolved via authenticated cloud resolver (${redactMediaUrl(data.mediaUrl)}).`,
        requiresManualMedia: false,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: this.providerName,
        status: 'ERROR',
        reason: `External cloud resolver error: ${msg}`,
        requiresManualMedia: false,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}
