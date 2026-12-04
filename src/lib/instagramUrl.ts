const PERMITTED_INSTAGRAM_HOSTS = new Set([
  'instagram.com',
  'www.instagram.com',
  'm.instagram.com',
  'l.instagram.com',
  'instagr.am',
  'www.instagr.am',
]);

const REEL_PATH_KEYWORDS = new Set(['reel', 'reels', 'p', 'tv']);

const RESERVED_NON_USERNAME_PREFIXES = new Set([
  'reel',
  'reels',
  'p',
  'tv',
  'stories',
  'explore',
  'accounts',
  'direct',
  'api',
  'static',
  'developer',
  'about',
  'legal',
  'share',
  'privacy',
  'terms',
]);

export function isPermittedInstagramHostname(host: string): boolean {
  const normalized = host.toLowerCase();
  return PERMITTED_INSTAGRAM_HOSTS.has(normalized) || normalized.endsWith('.instagram.com');
}

/**
 * Validates and extracts the canonical shortcode & normalized canonical Reel URL from:
 * - https://www.instagram.com/reel/SHORTCODE/
 * - https://www.instagram.com/reels/SHORTCODE/
 * - https://www.instagram.com/USERNAME/reel/SHORTCODE/
 * - https://www.instagram.com/USERNAME/reels/SHORTCODE/
 * - https://www.instagram.com/p/SHORTCODE/ (and /USERNAME/p/SHORTCODE/)
 * - https://instagr.am/reel/SHORTCODE/
 * - Direct shortcode: SHORTCODE
 *
 * Security: Any username segment present in the URL path is strictly untrusted syntax
 * validation only — callers must NEVER use URL usernames to grant source authorization.
 */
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

  // Pattern 2: Standard or username-prefixed Instagram URLs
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

    // Format A: /reel/SHORTCODE/ | /reels/SHORTCODE/ | /p/SHORTCODE/ | /tv/SHORTCODE/
    if (segments.length === 2 && REEL_PATH_KEYWORDS.has(segments[0].toLowerCase())) {
      const code = segments[1];
      if (/^[A-Za-z0-9_-]{9,25}$/.test(code)) {
        return {
          isValid: true,
          shortcode: code,
          canonicalUrl: `https://www.instagram.com/reel/${code}/`,
        };
      }
    }

    // Format B: /USERNAME/reel/SHORTCODE/ | /USERNAME/reels/SHORTCODE/ | /USERNAME/p/SHORTCODE/ | /USERNAME/tv/SHORTCODE/
    if (segments.length === 3 && REEL_PATH_KEYWORDS.has(segments[1].toLowerCase())) {
      const usernameSeg = segments[0].replace(/^@+/, '');
      const code = segments[2];
      if (
        !RESERVED_NON_USERNAME_PREFIXES.has(usernameSeg.toLowerCase()) &&
        /^[A-Za-z0-9._]{1,30}$/.test(usernameSeg) &&
        /^[A-Za-z0-9_-]{9,25}$/.test(code)
      ) {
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
