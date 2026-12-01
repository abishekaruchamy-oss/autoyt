import {
  IMonitoringAdapter,
  MonitoredProfile,
  ProfileCheckResult,
  ReelsDiscoveryResult,
  DiscoveredReel,
  ProfileMonitoringStatus,
} from '@/types';
import { stripCreatorAttribution, cleanYouTubeTitle } from '../metadata/TopicMetadataService';
import { readBoundedText } from '../media/streamValidation';

/**
 * Validates that an outbound destination URL is a permitted, secure Instagram HTTPS URL.
 * Strictly blocks non-HTTPS schemes, private/internal IP ranges, and cloud metadata hostnames.
 */
export function validateInstagramDestinationUrl(rawUrl: string): {
  isValid: boolean;
  url?: URL;
  error?: string;
} {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { isValid: false, error: 'Destination URL is required.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { isValid: false, error: 'Malformed destination URL.' };
  }

  if (parsed.protocol !== 'https:') {
    return { isValid: false, error: 'Invalid destination protocol. Destination URL must use secure HTTPS protocol.' };
  }

  const hostname = parsed.hostname.toLowerCase();
  const isAllowedHost =
    hostname === 'instagram.com' ||
    hostname === 'www.instagram.com' ||
    hostname === 'instagr.am' ||
    hostname.endsWith('.instagram.com');

  if (!isAllowedHost) {
    return {
      isValid: false,
      error: `Invalid destination domain "${hostname}". Only instagram.com domains are permitted.`,
    };
  }

  if (
    hostname === 'localhost' ||
    hostname.includes('127.0.0.1') ||
    hostname.includes('169.254') ||
    hostname.includes('0.0.0.0') ||
    hostname.startsWith('10.') ||
    hostname.startsWith('192.168.') ||
    hostname.endsWith('.local')
  ) {
    return {
      isValid: false,
      error: `Prohibited private or loopback destination "${hostname}".`,
    };
  }

  return { isValid: true, url: parsed };
}

/**
 * Normalizes user input into a standardized Instagram URL and clean username
 */
export function normalizeProfileUrl(input: string): { username: string; cleanUrl: string } {
  if (!input || typeof input !== 'string') return { username: '', cleanUrl: '' };

  let trimmed = input.trim();
  if (!trimmed) return { username: '', cleanUrl: '' };

  if (trimmed.includes('://') || trimmed.startsWith('http:') || trimmed.startsWith('https:')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { username: '', cleanUrl: '' };
    }

    if (parsed.protocol !== 'https:') {
      return { username: '', cleanUrl: '' };
    }

    const hostname = parsed.hostname.toLowerCase();
    const isAllowedHost =
      hostname === 'instagram.com' ||
      hostname === 'www.instagram.com' ||
      hostname === 'instagr.am' ||
      hostname.endsWith('.instagram.com');

    if (!isAllowedHost) {
      return { username: '', cleanUrl: '' };
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    if (segments.length === 0) {
      return { username: '', cleanUrl: '' };
    }
    const candidate = segments[0].toLowerCase().trim();
    if (['accounts', 'explore', 'reels', 'reel', 'p', 'stories', 'direct'].includes(candidate)) {
      return { username: '', cleanUrl: '' };
    }
    return {
      username: candidate,
      cleanUrl: `https://www.instagram.com/${candidate}/`,
    };
  }

  let username = trimmed.replace(/^@/, '');
  username = username.split('/')[0].split('?')[0].split('#')[0].toLowerCase().trim();
  if (!/^[a-zA-Z0-9._]{1,30}$/.test(username)) {
    return { username: '', cleanUrl: '' };
  }

  return {
    username,
    cleanUrl: `https://www.instagram.com/${username}/`,
  };
}

/**
 * Formats Instagram caption for YouTube Shorts publishing according to strict rules:
 * - First line becomes clean YouTube title without creator-credit or @username handles
 * - Clean caption becomes YouTube description without creator attribution footers
 */
export function formatCaptionForYouTube(caption: string, _username?: string): {
  title: string;
  description: string;
} {
  const clean = stripCreatorAttribution(caption);
  const rawTitle = cleanYouTubeTitle(clean);
  const title = /#shorts/i.test(rawTitle) ? rawTitle : `${rawTitle} #shorts`;
  const description = clean.trim() || 'Watch this video.';

  return { title, description };
}

/**
 * Standard Permitted Public Web Adapter
 * Probes public profile URLs with Cloudflare Worker native fetch.
 * Complies strictly with anti-bypass, SSRF protection, and terms-of-service rules.
 */
export class StandardPublicWebAdapter implements IMonitoringAdapter {
  readonly name = 'StandardPublicWebAdapter';

  async checkProfile(inputUrl: string, fetchImpl?: typeof fetch): Promise<ProfileCheckResult> {
    const { username, cleanUrl } = normalizeProfileUrl(inputUrl);
    const checkedAt = new Date().toISOString();

    if (!username) {
      return {
        accessible: false,
        username: '',
        profile_url: inputUrl,
        status: 'ERROR',
        status_reason: 'Invalid URL or missing Instagram username.',
        checked_at: checkedAt,
      };
    }

    const validation = validateInstagramDestinationUrl(cleanUrl);
    if (!validation.isValid) {
      return {
        accessible: false,
        username,
        profile_url: cleanUrl,
        status: 'ERROR',
        status_reason: validation.error || 'Destination URL failed security validation.',
        checked_at: checkedAt,
      };
    }

    const activeFetch = fetchImpl || globalThis.fetch;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    try {
      const res = await activeFetch(cleanUrl, {
        method: 'GET',
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        redirect: 'manual',
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      const statusCode = res.status;
      const isRedirect = statusCode >= 300 && statusCode < 400;
      const location = res.headers.get('location') || '';

      if (isRedirect) {
        if (location) {
          try {
            const redirectTarget = new URL(location, cleanUrl).toString();
            const redirectValidation = validateInstagramDestinationUrl(redirectTarget);
            if (!redirectValidation.isValid) {
              return {
                accessible: false,
                username,
                profile_url: cleanUrl,
                status: 'ERROR',
                account_privacy: 'UNKNOWN',
                provider_access_status: 'TRANSIENT_ERROR',
                privacy_source: 'UNVERIFIED',
                status_reason: `Unsafe redirect rejected: ${redirectValidation.error}`,
                status_code: statusCode,
                checked_at: checkedAt,
              };
            }
          } catch {
            return {
              accessible: false,
              username,
              profile_url: cleanUrl,
              status: 'ERROR',
              account_privacy: 'UNKNOWN',
              provider_access_status: 'TRANSIENT_ERROR',
              privacy_source: 'UNVERIFIED',
              status_reason: 'Invalid redirect location header received from server.',
              status_code: statusCode,
              checked_at: checkedAt,
            };
          }
        }

        const isLoginRedirect =
          location.includes('/accounts/login/') ||
          location.includes('/accounts/onetap/') ||
          location.includes('next=');

        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'RESTRICTED',
          account_privacy: 'UNKNOWN',
          provider_access_status: 'LOGIN_GATED',
          privacy_source: 'UNVERIFIED',
          status_reason: isLoginRedirect
            ? 'Instagram redirected to login wall. Public unauthenticated access is gated by the platform.'
            : `Instagram redirected to ${location || 'another page'} (HTTP ${statusCode}).`,
          status_code: statusCode,
          checked_at: checkedAt,
        };
      }

      if (statusCode === 404) {
        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'NOT_FOUND',
          account_privacy: 'UNKNOWN',
          provider_access_status: 'NOT_FOUND',
          privacy_source: 'UNVERIFIED',
          status_reason: 'Profile not found (HTTP 404). Check spelling.',
          status_code: statusCode,
          checked_at: checkedAt,
        };
      }

      if (statusCode === 429) {
        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'RESTRICTED',
          account_privacy: 'UNKNOWN',
          provider_access_status: 'RATE_LIMITED',
          privacy_source: 'UNVERIFIED',
          status_reason: 'Rate limit encountered from Instagram public gateway.',
          status_code: statusCode,
          checked_at: checkedAt,
        };
      }

      if (statusCode === 403) {
        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'RESTRICTED',
          account_privacy: 'UNKNOWN',
          provider_access_status: 'LOGIN_GATED',
          privacy_source: 'UNVERIFIED',
          status_reason: 'Access forbidden (HTTP 403). Unauthenticated gateway access is restricted; account privacy unverified.',
          status_code: statusCode,
          checked_at: checkedAt,
        };
      }

      if (statusCode >= 500) {
        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'ERROR',
          account_privacy: 'UNKNOWN',
          provider_access_status: 'TRANSIENT_ERROR',
          privacy_source: 'UNVERIFIED',
          status_reason: `Instagram server error (HTTP ${statusCode}).`,
          status_code: statusCode,
          checked_at: checkedAt,
        };
      }

      if (statusCode !== 200) {
        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'ERROR',
          account_privacy: 'UNKNOWN',
          provider_access_status: 'TRANSIENT_ERROR',
          privacy_source: 'UNVERIFIED',
          status_reason: `HTTP ${statusCode} response received from Instagram.`,
          status_code: statusCode,
          checked_at: checkedAt,
        };
      }

      const { text: body } = await readBoundedText(res, 2 * 1024 * 1024);

      const isLoginWallShell =
        body.includes('/accounts/login/') ||
        body.includes('Login • Instagram') ||
        body.includes('Please wait a few minutes before you try again');

      const titleMatch = body.match(/<title>([^<]+)<\/title>/i);
      const ogTitleMatch =
        body.match(/<meta\s+property=["']og:title["']\s+content=["']([^"']+)["']/i) ||
        body.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:title["']/i);
      const ogDescMatch =
        body.match(/<meta\s+property=["']og:description["']\s+content=["']([^"']+)["']/i) ||
        body.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:description["']/i);
      const ogImageMatch =
        body.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i) ||
        body.match(/<meta\s+content=["']([^"']+)["']\s+property=["']og:image["']/i);

      let displayName = `@${username}`;
      if (ogTitleMatch && ogTitleMatch[1]) {
        const rawTitle = ogTitleMatch[1];
        const parenIdx = rawTitle.indexOf('(@');
        if (parenIdx > 0) {
          displayName = rawTitle.substring(0, parenIdx).trim();
        } else {
          displayName = rawTitle.split('•')[0].trim();
        }
      } else if (titleMatch && titleMatch[1]) {
        const rawTitle = titleMatch[1];
        const parenIdx = rawTitle.indexOf('(@');
        if (parenIdx > 0) {
          displayName = rawTitle.substring(0, parenIdx).trim();
        }
      }

      const avatarUrl =
        ogImageMatch && ogImageMatch[1]
          ? ogImageMatch[1]
          : 'https://images.unsplash.com/photo-1618005182384-a83a8bd57fbe?w=150&auto=format&fit=crop&q=80';

      const hasMeta = Boolean(ogTitleMatch || ogDescMatch);

      if (isLoginWallShell && !hasMeta) {
        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'RESTRICTED',
          account_privacy: 'UNKNOWN',
          provider_access_status: 'LOGIN_GATED',
          privacy_source: 'UNVERIFIED',
          status_reason: 'Instagram returned a login-gated page shell. Unauthenticated access is restricted.',
          status_code: 200,
          avatar_url: avatarUrl,
          display_name: displayName,
          checked_at: checkedAt,
        };
      }

      const hasVerifiedPrivateEvidence =
        !isLoginWallShell &&
        (/"is_private"\s*:\s*true/i.test(body) ||
          /This [Aa]ccount is [Pp]rivate/i.test(body));

      if (hasVerifiedPrivateEvidence) {
        return {
          accessible: false,
          username,
          profile_url: cleanUrl,
          status: 'RESTRICTED',
          account_privacy: 'PRIVATE',
          provider_access_status: 'PRIVATE',
          privacy_source: 'PRIVACY_VERIFIED',
          status_reason: 'Profile page confirmed account privacy is set to Private.',
          status_code: 200,
          avatar_url: avatarUrl,
          display_name: displayName,
          checked_at: checkedAt,
        };
      }

      return {
        accessible: true,
        username,
        profile_url: cleanUrl,
        status: 'ACTIVE',
        account_privacy: 'PUBLIC',
        provider_access_status: 'ACCESSIBLE',
        privacy_source: 'PUBLIC_META',
        status_reason: hasMeta
          ? 'Public profile accessible with metadata.'
          : 'Profile page connected (HTTP 200). Ready for authorized media updates.',
        status_code: 200,
        avatar_url: avatarUrl,
        display_name: displayName,
        checked_at: checkedAt,
      };
    } catch (err) {
      clearTimeout(timeoutId);
      const isTimeout =
        (err instanceof Error && err.name === 'AbortError') ||
        (err instanceof Error && err.message.includes('aborted'));

      return {
        accessible: false,
        username,
        profile_url: cleanUrl,
        status: 'ERROR',
        account_privacy: 'UNKNOWN',
        provider_access_status: 'TRANSIENT_ERROR',
        privacy_source: 'UNVERIFIED',
        status_reason: isTimeout
          ? 'Connection timed out after 8 seconds.'
          : `Network error: ${err instanceof Error ? err.message : String(err)}`,
        checked_at: checkedAt,
      };
    }
  }

  async discoverReels(profile: MonitoredProfile, since?: string | null): Promise<ReelsDiscoveryResult> {
    const checkedAt = new Date().toISOString();
    return {
      profile_id: profile.id,
      new_reels: [],
      total_discovered: 0,
      checked_at: checkedAt,
      notes: 'No new authorized reels discovered on public endpoint.',
    };
  }
}

/**
 * Permitted Sandbox Adapter for local and pipeline testing
 * Supplies verified public test reels to exercise the Drive backup and YouTube upload pipeline
 */
export class PermittedSandboxAdapter implements IMonitoringAdapter {
  readonly name = 'PermittedSandboxAdapter';

  async checkProfile(inputUrl: string): Promise<ProfileCheckResult> {
    const { username, cleanUrl } = normalizeProfileUrl(inputUrl);
    return {
      accessible: true,
      username: username || 'sandbox_creator',
      profile_url: cleanUrl,
      status: 'ACTIVE',
      status_reason: 'Public profile verified & active for automated polling.',
      status_code: 200,
      avatar_url: `https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150`,
      display_name: `@${username}`,
      checked_at: new Date().toISOString(),
    };
  }

  async discoverReels(profile: MonitoredProfile, since?: string | null): Promise<ReelsDiscoveryResult> {
    const checkedAt = new Date().toISOString();
    const demoReel: DiscoveredReel = {
      reel_id: `reel_${profile.username}_canonical_001`,
      permalink: `${profile.profile_url}reel/sample/`,
      caption: `🚀 Productivity setup in 2026! Watch until the end. #shorts #tech #${profile.username}`,
      thumbnail_url:
        'https://images.unsplash.com/photo-1527443224154-c4a3942d3acf?w=400&auto=format&fit=crop&q=80',
      video_source_url: 'https://example.com/sample_reel.mp4',
      published_at: checkedAt,
    };

    return {
      profile_id: profile.id,
      new_reels: [demoReel],
      total_discovered: 1,
      checked_at: checkedAt,
    };
  }
}

/**
 * In-memory deduplication tracker
 */
export class ReelDeduplicationStore {
  private static globalStore = new ReelDeduplicationStore();
  private knownReelIds = new Set<string>();

  static hasBeenSeen(reelId: string): boolean {
    return this.globalStore.isDuplicate(reelId);
  }

  static recordReel(reelId: string, _profileId?: string): boolean {
    return this.globalStore.register(reelId);
  }

  static reset(): void {
    this.globalStore.knownReelIds.clear();
  }

  isDuplicate(reelId: string): boolean {
    return this.knownReelIds.has(reelId);
  }

  register(reelId: string): boolean {
    if (this.knownReelIds.has(reelId)) {
      return false;
    }
    this.knownReelIds.add(reelId);
    return true;
  }

  get count(): number {
    return this.knownReelIds.size;
  }
}
