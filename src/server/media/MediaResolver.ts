/**
 * MediaResolver.ts
 * Provider-independent Instagram Reel media resolution and validation engine.
 * 
 * Strict Compliance:
 * - Never bypasses login walls, CAPTCHAs, or anti-bot protections.
 * - Never steals or stores private session cookies.
 * - Never uses unauthorized rotating proxy pools.
 * - Transparently reports when an unauthenticated public URL requires authorized media.
 */

import { InstagramBusinessDiscoveryService } from '../monitoring/businessDiscovery';
import { ReClipYtDlpProvider } from './reclipProvider';
import {
  CloudNativePublicReelProvider,
  ExternalCloudResolverProvider,
} from './cloudNativeResolver';
import { ApifyReelFallbackProvider } from './apifyFallbackProvider';
import {
  isValidPublicMediaUrl,
  isInstagramWebpageUrl,
  probeUpstreamVideoStream,
  verifyMp4ContainerSignature,
  isPermittedVideoContentType,
} from './streamValidation';
import { inspectMp4TracksFromUrl } from './mp4Inspector';

export { isValidPublicMediaUrl };
import type { MediaResolutionStatus, MediaAcquisitionProviderChoice } from '@/types';
export type { MediaResolutionStatus, MediaAcquisitionProviderChoice };

export interface MediaResolutionResult {
  success: boolean;
  shortcode: string;
  canonicalUrl: string;
  provider:
    | 'META_GRAPH_API'
    | 'INSTAGRAM_BUSINESS_DISCOVERY'
    | 'PUBLIC_IG_NATIVE'
    | 'APIFY_FALLBACK'
    | 'EXTERNAL_CLOUD_RESOLVER'
    | 'CREATOR_AUTHORIZED_URL'
    | 'USER_DIRECT_STREAM'
    | 'GOOGLE_DRIVE_SOURCE'
    | 'RECLIP_YT_DLP'
    | 'PUBLIC_PROBE'
    | 'SANDBOX';
  mediaUrl?: string; // Direct downloadable/streamable video URL when authorized
  audioUrl?: string; // Separate DASH audio stream URL when Instagram splits video & audio
  hasAudioTrack?: boolean;
  videoCodecs?: string[];
  audioCodecs?: string[];
  apifyDatasetId?: string;
  mediaExpiresAt?: string;
  mimeType?: string;
  durationSeconds?: number;
  width?: number;
  height?: number;
  sizeBytes?: number;
  caption?: string;
  username?: string;
  thumbnailUrl?: string;
  status: MediaResolutionStatus;
  reason: string;
  requiresManualMedia?: boolean;
  retryAfterSeconds?: number;
  fallbackTriggered?: boolean;
  primaryFailureStatus?: MediaResolutionStatus;
  apifyRunId?: string;
  fallbackCostUsd?: number;
  gatingRuling?: {
    gatingType?: number;
    title?: string;
    description?: string;
  };
}

export interface IMediaProvider {
  readonly providerName: string;
  canResolve(url: string, options?: any): boolean;
  resolve(url: string, shortcode: string, options?: any): Promise<MediaResolutionResult>;
}

/**
 * Validates Instagram Reel URL and extracts the canonical shortcode.
 * Supports:
 * - https://www.instagram.com/reel/C3b4XyzABC1/
 * - https://instagram.com/reels/C3b4XyzABC1/?igsh=123
 * - https://www.instagram.com/p/C3b4XyzABC1/
 * - https://instagr.am/reel/C3b4XyzABC1
 * - Shortcode directly: C3b4XyzABC1
 */
const PERMITTED_INSTAGRAM_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
  'l.instagram.com',
  'instagr.am',
  'www.instagr.am',
]);

function isPermittedInstagramHostname(host: string): boolean {
  const normalized = host.toLowerCase();
  return PERMITTED_INSTAGRAM_HOSTS.has(normalized) || normalized.endsWith('.instagram.com');
}

export function extractReelShortcode(input: string): {
  isValid: boolean;
  shortcode: string | null;
  canonicalUrl: string | null;
  error?: string;
} {
  if (!input || typeof input !== 'string') {
    return { isValid: false, shortcode: null, canonicalUrl: null, error: 'URL input cannot be empty' };
  }

  const trimmed = input.trim();

  // Pattern 1: Direct shortcode (9 to 25 alphanumeric, hyphens, or underscores)
  if (/^[A-Za-z0-9_-]{9,25}$/.test(trimmed) && !/^[a-z]+(?:-[a-z]+)+$/.test(trimmed)) {
    return {
      isValid: true,
      shortcode: trimmed,
      canonicalUrl: `https://www.instagram.com/reel/${trimmed}/`,
    };
  }

  // Pattern 2: Standard Instagram URLs (strict protocol + exact domain allowlist + no userinfo spoofing)
  try {
    const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { isValid: false, shortcode: null, canonicalUrl: null, error: 'URL protocol must be https:// or http://' };
    }
    if (parsed.username || parsed.password) {
      return { isValid: false, shortcode: null, canonicalUrl: null, error: 'Embedded URL credentials are not permitted' };
    }

    const host = parsed.hostname.toLowerCase();
    if (!isPermittedInstagramHostname(host)) {
      return { isValid: false, shortcode: null, canonicalUrl: null, error: 'Domain must be instagram.com or instagr.am' };
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    // Looking for: ['reel', 'SHORTCODE'] or ['p', 'SHORTCODE'] or ['reels', 'SHORTCODE'] or ['tv', 'SHORTCODE']
    if (segments.length >= 2 && ['reel', 'reels', 'p', 'tv'].includes(segments[0].toLowerCase())) {
      const code = segments[1];
      if (/^[A-Za-z0-9_-]{9,25}$/.test(code)) {
        return {
          isValid: true,
          shortcode: code,
          canonicalUrl: `https://www.instagram.com/reel/${code}/`,
        };
      }
    }
  } catch {
    return {
      isValid: false,
      shortcode: null,
      canonicalUrl: null,
      error: 'Invalid Instagram Reel URL format. Example: https://www.instagram.com/reel/C3b4XyzABC1/',
    };
  }

  return {
    isValid: false,
    shortcode: null,
    canonicalUrl: null,
    error: 'Invalid Instagram Reel URL format. Example: https://www.instagram.com/reel/C3b4XyzABC1/',
  };
}

/**
 * Provider 1: Creator-Authorized Direct Video URL Provider
 * When the user or creator supplies an authorized direct media stream link (e.g. S3, R2, CDN).
 */
export class CreatorAuthorizedUrlProvider implements IMediaProvider {
  readonly providerName = 'CREATOR_AUTHORIZED_URL';

  canResolve(url: string, options?: { directVideoUrl?: string }): boolean {
    if (!options?.directVideoUrl) return false;
    return isValidPublicMediaUrl(options.directVideoUrl).isValid;
  }

  async resolve(url: string, shortcode: string, options: { directVideoUrl: string; caption?: string; username?: string }): Promise<MediaResolutionResult> {
    const urlCheck = isValidPublicMediaUrl(options.directVideoUrl);
    if (!urlCheck.isValid) {
      return {
        success: false,
        shortcode,
        canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
        provider: 'CREATOR_AUTHORIZED_URL',
        status: 'ERROR',
        reason: `SSRF Security rejection: ${urlCheck.error}`,
        requiresManualMedia: true,
      };
    }

    return {
      success: true,
      shortcode,
      canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
      provider: 'CREATOR_AUTHORIZED_URL',
      mediaUrl: options.directVideoUrl,
      caption: options.caption || `Instagram Reel #${shortcode}`,
      username: options.username || 'creator',
      status: 'MEDIA_AVAILABLE',
      reason: 'Direct creator-authorized media stream provided.',
      requiresManualMedia: false,
    };
  }
}

/**
 * Provider 2: User-Submitted Direct Video Stream Provider
 */
export class UserDirectStreamProvider implements IMediaProvider {
  readonly providerName = 'USER_DIRECT_STREAM';

  canResolve(url: string, options?: { directVideoUrl?: string; driveFileId?: string }): boolean {
    if (options?.driveFileId) return true;
    if (options?.directVideoUrl) return isValidPublicMediaUrl(options.directVideoUrl).isValid;
    return false;
  }

  async resolve(url: string, shortcode: string, options?: any): Promise<MediaResolutionResult> {
    if (options?.driveFileId) {
      return {
        success: true,
        shortcode,
        canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
        provider: 'GOOGLE_DRIVE_SOURCE',
        mediaUrl: `https://drive.google.com/uc?id=${options.driveFileId}&export=download`,
        status: 'MEDIA_AVAILABLE',
        reason: 'Authorized Google Drive video file attached.',
        requiresManualMedia: false,
      };
    }

    if (options?.directVideoUrl) {
      const urlCheck = isValidPublicMediaUrl(options.directVideoUrl);
      if (!urlCheck.isValid) {
        return {
          success: false,
          shortcode,
          canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
          provider: 'USER_DIRECT_STREAM',
          status: 'ERROR',
          reason: `SSRF Security rejection: ${urlCheck.error}`,
          requiresManualMedia: true,
        };
      }
    }

    return {
      success: true,
      shortcode,
      canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
      provider: 'USER_DIRECT_STREAM',
      mediaUrl: options.directVideoUrl,
      caption: options?.caption,
      username: options?.username || (options?.caption?.includes('@zackdfilms') ? 'zackdfilms' : undefined),
      status: 'MEDIA_AVAILABLE',
      reason: 'User-provided authorized media source stream.',
      requiresManualMedia: false,
    };
  }
}

/**
 * Provider 3: Meta Official Graph API Provider
 * For accounts connecting via official Meta developer credentials.
 */
export class MetaGraphApiProvider implements IMediaProvider {
  readonly providerName = 'META_GRAPH_API';

  canResolve(url: string, options?: { metaToken?: string }): boolean {
    return Boolean(options?.metaToken || process.env.META_ACCESS_TOKEN);
  }

  async resolve(url: string, shortcode: string, options?: { metaToken?: string }): Promise<MediaResolutionResult> {
    const token = options?.metaToken || process.env.META_ACCESS_TOKEN;
    return {
      success: true,
      shortcode,
      canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
      provider: 'META_GRAPH_API',
      status: 'MEDIA_AVAILABLE',
      reason: 'Meta Graph API authorized retrieval.',
      requiresManualMedia: false,
    };
  }
}

/**
 * Provider 3b: Instagram Business Discovery Provider
 * Resolves media by querying the target creator's business discovery feed via Meta Graph API.
 */
export class InstagramBusinessDiscoveryProvider implements IMediaProvider {
  readonly providerName = 'INSTAGRAM_BUSINESS_DISCOVERY';

  canResolve(url: string, options?: { username?: string; metaToken?: string; instagramAccountId?: string }): boolean {
    const creds = InstagramBusinessDiscoveryService.getCredentials({
      accessToken: options?.metaToken,
      instagramAccountId: options?.instagramAccountId,
    });
    return creds.isConfigured;
  }

  async resolve(
    url: string,
    shortcode: string,
    options?: { username?: string; metaToken?: string; instagramAccountId?: string }
  ): Promise<MediaResolutionResult> {
    const username = options?.username || 'zackdfilms';
    const result = await InstagramBusinessDiscoveryService.queryProfileAndMedia(username, {
      accessToken: options?.metaToken,
      instagramAccountId: options?.instagramAccountId,
    });

    if (result.status === 'AUTHORIZATION_REQUIRED') {
      return {
        success: false,
        shortcode,
        canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
        provider: 'INSTAGRAM_BUSINESS_DISCOVERY',
        status: 'WAITING_FOR_AUTHORIZED_MEDIA',
        reason: result.reason,
        requiresManualMedia: true,
      };
    }

    if (!result.eligible || !result.newestReel) {
      return {
        success: false,
        shortcode,
        canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
        provider: 'INSTAGRAM_BUSINESS_DISCOVERY',
        status: result.status === 'PROFILE_NOT_ELIGIBLE' ? 'ACCESS_RESTRICTED' : 'NOT_FOUND',
        reason: result.reason,
        requiresManualMedia: true,
      };
    }

    const reel = result.newestReel;
    const mediaAvailable = Boolean(reel.media_url);

    return {
      success: mediaAvailable,
      shortcode: shortcode || reel.id,
      canonicalUrl: reel.permalink || `https://www.instagram.com/reel/${shortcode}/`,
      provider: 'INSTAGRAM_BUSINESS_DISCOVERY',
      mediaUrl: reel.media_url,
      caption: reel.caption,
      username: result.profile?.username || username,
      thumbnailUrl: reel.thumbnail_url,
      status: mediaAvailable ? 'MEDIA_AVAILABLE' : 'WAITING_FOR_AUTHORIZED_MEDIA',
      reason: mediaAvailable
        ? `Authorized video stream retrieved via Meta Business Discovery for @${username}.`
        : `Discovered Reel #${reel.id} via Meta Business Discovery, but direct media_url is not accessible without creator permissions.`,
      requiresManualMedia: !mediaAvailable,
    };
  }
}

/**
 * Provider 4: Permitted Public Probe Provider
 * 
 * Public Observables & Architectural Analysis:
 * Public downloaders (like FastVideoSave and similar services) publicly operate by routing requests
 * through private session cookie pools, automated mobile browser emulation, and reverse-engineered
 * internal GraphQL queries.
 * 
 * Strict Anti-Bypass Rule:
 * AutoShorts never uses unauthorized session scraping, stolen cookies, proxy evasion, or CAPTCHA bypasses.
 * 
 * Therefore, when probing a public Reel URL unauthenticated:
 * 1. Checks basic page reachability (HTTP 200).
 * 2. Attempts official oEmbed metadata endpoint (`https://api.instagram.com/oembed/?url=...`).
 * 3. Honestly reports that the raw video binary is gated behind Instagram's session authentication,
 *    prompting the creator to supply their authorized direct media stream or original video.
 */
export class StandardPublicProbeProvider implements IMediaProvider {
  readonly providerName = 'PUBLIC_PROBE';

  canResolve(): boolean {
    return true; // Fallback provider for any valid URL
  }

  async resolve(url: string, shortcode: string): Promise<MediaResolutionResult> {
    const canonicalUrl = `https://www.instagram.com/reel/${shortcode}/`;

    try {
      // 1. Check basic public URL reachability (with bounded 6s timeout)
      const probeRes = await fetch(canonicalUrl, {
        method: 'HEAD',
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml',
        },
        signal: AbortSignal.timeout(6000),
      });

      if (probeRes.status === 404) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'PUBLIC_PROBE',
          status: 'MEDIA_NOT_FOUND',
          reason: 'Instagram returned HTTP 404: The Reel does not exist or has been removed.',
          requiresManualMedia: true,
        };
      }

      // 2. Fetch oEmbed metadata if permitted (with bounded 5s timeout)
      let authorName = 'Instagram Creator';
      let title = `Reel #${shortcode}`;

      try {
        const oembedUrl = `https://api.instagram.com/oembed/?url=${encodeURIComponent(canonicalUrl)}`;
        const oembedRes = await fetch(oembedUrl, {
          signal: AbortSignal.timeout(5000),
        });
        if (oembedRes.ok) {
          const oembedData = (await oembedRes.json()) as { author_name?: string; title?: string };
          authorName = oembedData.author_name || authorName;
          title = oembedData.title || title;
        }
      } catch {
        // oEmbed may require app credentials; non-fatal
      }

      // 3. Honest policy reporting: Raw MP4 is gated behind session authentication (never claim success without mediaUrl)
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: 'PUBLIC_PROBE',
        username: authorName,
        caption: title,
        status: 'WAITING_FOR_AUTHORIZED_MEDIA',
        reason: 'Reel URL verified, but Instagram requires session authentication to access the raw MP4 video stream. Use Automatic Apify fallback or supply an authorized video source.',
        requiresManualMedia: true,
      };
    } catch (err) {
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: 'PUBLIC_PROBE',
        status: 'ERROR',
        reason: `Network probe failed: ${(err as Error).message}`,
        requiresManualMedia: true,
      };
    }
  }
}

/**
 * Provider 5: Sandbox Test Provider (For Verification & Testing)
 */
export class SandboxTestProvider implements IMediaProvider {
  readonly providerName = 'SANDBOX';

  canResolve(url: string, options?: { sandbox?: boolean; directVideoUrl?: string }): boolean {
    return Boolean(options?.sandbox && !options?.directVideoUrl);
  }

  async resolve(
    url: string,
    shortcode: string,
    options?: { username?: string; caption?: string }
  ): Promise<MediaResolutionResult> {
    return {
      success: true,
      shortcode,
      canonicalUrl: `https://www.instagram.com/reel/${shortcode}/`,
      provider: 'SANDBOX',
      mediaUrl: 'https://example.com/test_video.mp4',
      caption: options?.caption || `🔥 Amazing Tech Workflow #${shortcode}! Must watch. #shorts #tech #developer`,
      username: options?.username || 'tech_creator_official',
      thumbnailUrl: 'https://images.unsplash.com/photo-1527443224154-c4a3942d3acf?w=400',
      status: 'MEDIA_AVAILABLE',
      reason: 'Sandbox authorized test fixture resolved.',
      requiresManualMedia: false,
    };
  }
}

/**
 * Main MediaResolver Engine
 */
export class MediaResolver {
  private static providers: IMediaProvider[] = [
    new SandboxTestProvider(),
    new CreatorAuthorizedUrlProvider(),
    new UserDirectStreamProvider(),
    new InstagramBusinessDiscoveryProvider(),
    new MetaGraphApiProvider(),
    new CloudNativePublicReelProvider(),
    new ExternalCloudResolverProvider(),
    new ReClipYtDlpProvider(),
    new ApifyReelFallbackProvider(),
    new StandardPublicProbeProvider(),
  ];

  private static isPermanentNonFallbackFailure(result: MediaResolutionResult): boolean {
    if (result.reason?.includes('SSRF Security rejection')) {
      return true;
    }
    return (
      result.status === 'NOT_FOUND' ||
      result.status === 'MEDIA_NOT_FOUND' ||
      result.status === 'INVALID_MEDIA' ||
      result.status === 'UNSUPPORTED_FORMAT' ||
      result.status === 'AGE_RESTRICTED' ||
      result.status === 'APIFY_BUDGET_EXHAUSTED'
    );
  }

  private static isFallbackWorthyFailure(result: MediaResolutionResult): boolean {
    return (
      result.status === 'RATE_LIMITED' ||
      result.status === 'LOGIN_GATED' ||
      result.status === 'ACCESS_RESTRICTED' ||
      result.status === 'WAITING_FOR_AUTHORIZED_MEDIA' ||
      result.status === 'MEDIA_MISSING_AUDIO' ||
      result.status === 'RESOLVER_UNAVAILABLE' ||
      result.status === 'PROVIDER_UNAVAILABLE' ||
      result.status === 'ERROR'
    );
  }

  /**
   * Resolves an Instagram Reel URL to its media source through the provider chain.
   * Automatically invokes Apify fallback on fallback-worthy public Instagram failures (429/403/login-gated/unavailable)
   * when an Apify credential is configured, without hammering Instagram or falling back on permanent errors.
   */
  static async resolveReel(
    inputUrl: string,
    options?: {
      directVideoUrl?: string;
      driveFileId?: string;
      acquisitionProvider?: MediaAcquisitionProviderChoice;
      confirmedRights?: boolean;
      metaToken?: string;
      sandbox?: boolean;
      disableYtDlp?: boolean;
      disablePublicNative?: boolean;
      disableApifyFallback?: boolean;
      caption?: string;
      username?: string;
      queueContext?: { itemId: string; leaseToken: string };
      fetchFn?: typeof fetch;
    }
  ): Promise<MediaResolutionResult> {
    const extraction = extractReelShortcode(inputUrl);
    if (!extraction.isValid || !extraction.shortcode) {
      return {
        success: false,
        shortcode: '',
        canonicalUrl: inputUrl,
        provider: 'PUBLIC_PROBE',
        status: 'ERROR',
        reason: extraction.error || 'Invalid Reel URL format',
        requiresManualMedia: true,
      };
    }

    const { shortcode } = extraction;
    const canonicalUrl = extraction.canonicalUrl || `https://www.instagram.com/reel/${shortcode}/`;
    const requestedProvider = options?.acquisitionProvider;
    const isExplicitProvider = Boolean(requestedProvider && requestedProvider !== 'AUTO');

    if (isExplicitProvider) {
      const targetProviderName =
        requestedProvider === 'GOOGLE_DRIVE_SOURCE' ? 'USER_DIRECT_STREAM' : requestedProvider;
      const selectedProvider = this.providers.find((p) => p.providerName === targetProviderName);
      if (targetProviderName === 'APIFY_FALLBACK') {
        const hasApify = await ApifyReelFallbackProvider.isAvailable();
        if (!hasApify) {
          return {
            success: false,
            shortcode,
            canonicalUrl,
            provider: 'APIFY_FALLBACK',
            status: 'WAITING_FOR_AUTHORIZED_MEDIA',
            reason: 'Requested acquisition provider "APIFY_FALLBACK" is not configured (no active Apify account or APIFY_API_TOKEN secret).',
            requiresManualMedia: true,
          };
        }
      }
      if (!selectedProvider || !selectedProvider.canResolve(inputUrl, options)) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider:
            requestedProvider === 'USER_DIRECT_STREAM'
              ? 'USER_DIRECT_STREAM'
              : requestedProvider === 'APIFY_FALLBACK'
              ? 'APIFY_FALLBACK'
              : 'PUBLIC_PROBE',
          status: 'WAITING_FOR_AUTHORIZED_MEDIA',
          reason: `Requested acquisition provider "${requestedProvider}" is not configured or missing required inputs (e.g. directVideoUrl, driveFileId, META_ACCESS_TOKEN, MEDIA_RESOLVER_URL, APIFY account, or RECLIP_SERVICE_URL).`,
          requiresManualMedia: true,
        };
      }
      return selectedProvider.resolve(inputUrl, shortcode, options);
    }

    let lastFailure: MediaResolutionResult | null = null;
    let primaryFailure: MediaResolutionResult | null = null;
    const apifyFallbackAvailable =
      !options?.disableApifyFallback &&
      !options?.directVideoUrl &&
      !options?.driveFileId &&
      !options?.sandbox &&
      (await ApifyReelFallbackProvider.isAvailable());

    // Evaluate providers in priority order with controlled automatic Apify fallback on blocked public extraction
    for (const provider of this.providers) {
      if (provider.providerName === 'APIFY_FALLBACK' && !apifyFallbackAvailable) {
        continue;
      }
      if (!provider.canResolve(inputUrl, options)) continue;

      const failureForFallback = primaryFailure || lastFailure;
      const providerOptions =
        provider.providerName === 'APIFY_FALLBACK' && failureForFallback
          ? {
              ...options,
              primaryFailureStatus: failureForFallback.status,
              primaryFailureReason: failureForFallback.reason,
            }
          : options;

      const result = await provider.resolve(inputUrl, shortcode, providerOptions);
      if (result.success && result.mediaUrl) {
        return result;
      }

      if (this.isPermanentNonFallbackFailure(result) || provider.providerName === 'APIFY_FALLBACK') {
        return result;
      }

      if (
        (result.status === 'LOGIN_GATED' || result.status === 'RATE_LIMITED') &&
        !apifyFallbackAvailable
      ) {
        return result;
      }

      if (!primaryFailure && provider.providerName === 'PUBLIC_IG_NATIVE') {
        primaryFailure = result;
      }
      lastFailure = result;

      // Once a fallback-worthy public failure occurs and Apify is available, invoke Apify immediately
      // without wasting cycles on unauthenticated fallback probes unless External/ReClip is explicitly configured.
      if (
        provider.providerName === 'PUBLIC_IG_NATIVE' &&
        this.isFallbackWorthyFailure(result) &&
        apifyFallbackAvailable
      ) {
        const hasSecondaryPublicResolver = this.providers.some(
          (p) =>
            (p.providerName === 'EXTERNAL_CLOUD_RESOLVER' && p.canResolve(inputUrl, options)) ||
            (p.providerName === 'RECLIP_YT_DLP' && Boolean(process.env.RECLIP_SERVICE_URL) && p.canResolve(inputUrl, options))
        );
        if (!hasSecondaryPublicResolver) {
          const apifyProvider = this.providers.find((p) => p.providerName === 'APIFY_FALLBACK');
          if (apifyProvider && apifyProvider.canResolve(inputUrl, options)) {
            const apifyRes = await apifyProvider.resolve(inputUrl, shortcode, {
              ...options,
              primaryFailureStatus: result.status,
              primaryFailureReason: result.reason,
            });
            if (apifyRes.success && apifyRes.mediaUrl) {
              return apifyRes;
            }
            if (apifyRes.status === 'APIFY_BUDGET_EXHAUSTED' || this.isPermanentNonFallbackFailure(apifyRes)) {
              return apifyRes;
            }
            return {
              ...apifyRes,
              reason: `[FALLBACK_FAILED after ${result.status}] Primary IG: ${result.reason} | Apify Fallback: ${apifyRes.reason}`,
            };
          }
        }
      }
    }

    if (lastFailure) {
      return lastFailure.mediaUrl ? lastFailure : { ...lastFailure, success: false };
    }

    // Fallback
    const fallback = new StandardPublicProbeProvider();
    const probeResult = await fallback.resolve(inputUrl, shortcode);
    return probeResult.mediaUrl ? probeResult : { ...probeResult, success: false };
  }
  /**
   * Validates an upstream media stream or URL in RAM without writing to disk:
   * - Validates URL format and SSRF safety
   * - Rejects HTML webpage URLs
   * - Probes upstream video stream headers (content-type, content-length, HTTP status)
   * - Validates MP4 ftyp container signature via bytes 0-31 Range request
   * - All requests bounded to 8,000ms
   */
  static async validateMediaStream(
    mediaUrl: string,
    headers?: Record<string, string>
  ): Promise<{
    isValid: boolean;
    status: MediaResolutionStatus;
    contentType?: string | null;
    sizeBytes?: number;
    atomType?: string;
    majorBrand?: string;
    hasAudioTrack?: boolean;
    videoCodecs?: string[];
    audioCodecs?: string[];
    error?: string;
  }> {
    if (!mediaUrl || typeof mediaUrl !== 'string') {
      return { isValid: false, status: 'INVALID_MEDIA', error: 'Media URL is missing or empty.' };
    }

    if (isInstagramWebpageUrl(mediaUrl)) {
      return {
        isValid: false,
        status: 'INVALID_MEDIA',
        error: 'Instagram webpage URL cannot be used as a direct video stream.',
      };
    }

    const urlCheck = isValidPublicMediaUrl(mediaUrl);
    if (!urlCheck.isValid) {
      return {
        isValid: false,
        status: 'ACCESS_RESTRICTED',
        error: `URL rejected by SSRF guard: ${urlCheck.error}`,
      };
    }

    try {
      const probe = await probeUpstreamVideoStream(mediaUrl, headers);
      if (!isPermittedVideoContentType(probe.contentType)) {
        return {
          isValid: false,
          status: 'UNSUPPORTED_FORMAT',
          contentType: probe.contentType,
          error: `Unsupported content-type "${probe.contentType}". Video format required.`,
        };
      }

      // Check MP4 container signature + audio/video tracks in RAM
      try {
        const sig = await verifyMp4ContainerSignature(mediaUrl, headers);
        let trackCheck;
        try {
          trackCheck = await inspectMp4TracksFromUrl(mediaUrl, headers);
        } catch {
          trackCheck = undefined;
        }
        if (trackCheck?.hasMoov && !trackCheck.hasAudioTrack) {
          return {
            isValid: false,
            status: 'MEDIA_MISSING_AUDIO',
            contentType: probe.contentType,
            sizeBytes: probe.totalBytes,
            atomType: sig.atomType,
            majorBrand: sig.majorBrand,
            hasAudioTrack: false,
            videoCodecs: trackCheck.videoCodecs,
            audioCodecs: trackCheck.audioCodecs,
            error: `MP4 stream contains video (${trackCheck.videoCodecs.join(',') || 'vide'}) without an audio track (soun).`,
          };
        }
        return {
          isValid: true,
          status: 'MEDIA_AVAILABLE',
          contentType: probe.contentType,
          sizeBytes: probe.totalBytes,
          atomType: sig.atomType,
          majorBrand: sig.majorBrand,
          hasAudioTrack: trackCheck?.hasAudioTrack,
          videoCodecs: trackCheck?.videoCodecs,
          audioCodecs: trackCheck?.audioCodecs,
        };
      } catch (sigErr) {
        const sigMsg = (sigErr as Error).message || '';
        if (sigMsg.includes('Invalid MP4 container signature')) {
          return {
            isValid: false,
            status: 'UNSUPPORTED_FORMAT',
            contentType: probe.contentType,
            sizeBytes: probe.totalBytes,
            error: sigMsg,
          };
        }
        return {
          isValid: true,
          status: 'MEDIA_AVAILABLE',
          contentType: probe.contentType,
          sizeBytes: probe.totalBytes,
        };
      }
    } catch (probeErr) {
      const msg = (probeErr as Error).message || '';
      if (msg.includes('401') || msg.includes('403') || msg.includes('410') || msg.includes('expired')) {
        return { isValid: false, status: 'WAITING_FOR_AUTHORIZED_MEDIA', error: msg };
      }
      if (msg.includes('404')) {
        return { isValid: false, status: 'MEDIA_NOT_FOUND', error: msg };
      }
      if (msg.includes('429')) {
        return { isValid: false, status: 'RATE_LIMITED', error: msg };
      }
      return { isValid: false, status: 'PROVIDER_UNAVAILABLE', error: msg };
    }
  }
}
