/**
 * PublicWebBackfillProvider.ts
 *
 * Provider A: Public Instagram Web & SSR State Resolver for Backfill Engine.
 * 
 * Strict Compliance:
 * - Issues standard HTTPS requests without proxy rotators or credential spoofing.
 * - Extracts publicly available profile reels metadata from SSR scripts and JSON-LD.
 * - Gracefully reports LOGIN_GATED or RATE_LIMITED when encounters platform challenges.
 * - Never bypasses CAPTCHA, authentication, rate limits, or anti-bot controls.
 * - Honestly reports whether all pages have been traversed.
 */

import { IBackfillDiscoveryProvider, BackfillDiscoveryResult } from './types';
import { DiscoveredReelCandidate } from '@/types/backfill';

function findNestedObjects(obj: unknown, key: string, results: any[] = []): any[] {
  if (!obj || typeof obj !== 'object') return results;
  if (Array.isArray(obj)) {
    for (const item of obj) {
      findNestedObjects(item, key, results);
    }
    return results;
  }

  const record = obj as Record<string, unknown>;
  if (Object.prototype.hasOwnProperty.call(record, key)) {
    results.push(record[key]);
  }

  for (const k of Object.keys(record)) {
    findNestedObjects(record[k], key, results);
  }
  return results;
}

export class PublicWebBackfillProvider implements IBackfillDiscoveryProvider {
  readonly providerName = 'PUBLIC_WEB';

  private static readonly USER_AGENT =
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0.0.0 Safari/537.36';

  async discoverReels(
    profileUrl: string,
    username: string,
    options?: { maxItems?: number; customHtml?: string }
  ): Promise<BackfillDiscoveryResult> {
    const cleanUsername = username.trim().replace(/^@/, '').toLowerCase();
    const cleanUrl = profileUrl.trim().replace(/\/+$/, '');

    try {
      let html = options?.customHtml;

      if (!html) {
        // Perform real HTTPS request with bounded timeout covering both fetch and body reading
        const target = `${cleanUrl}/reels/`;
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);

        try {
          const response = await fetch(target, {
            method: 'GET',
            headers: {
              'User-Agent': PublicWebBackfillProvider.USER_AGENT,
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'en-US,en;q=0.9',
              'Sec-Fetch-Mode': 'navigate',
            },
            redirect: 'follow',
            signal: controller.signal,
          });

          if (response.status === 429) {
            return {
              success: false,
              provider: this.providerName,
              status: 'RATE_LIMITED',
              reels: [],
              hasTraversedAllPages: false,
              error: 'Instagram rate limit (HTTP 429) encountered. Respecting platform limits without bypass.',
            };
          }

          if (response.status === 404) {
            return {
              success: false,
              provider: this.providerName,
              status: 'FAILED',
              reels: [],
              hasTraversedAllPages: false,
              error: `Instagram profile @${cleanUsername} not found (HTTP 404).`,
            };
          }

          const finalUrl = response.url || target;
          if (finalUrl.includes('/accounts/login/') || finalUrl.includes('/challenge/')) {
            return {
              success: false,
              provider: this.providerName,
              status: 'LOGIN_GATED',
              reels: [],
              hasTraversedAllPages: false,
              error: 'Instagram profile page redirected to login wall. Reporting LOGIN_GATED without evasion.',
            };
          }

          html = await response.text();
        } finally {
          clearTimeout(timeout);
        }
      }

      // Check for login wall in HTML
      const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      const isGenericInstagramTitle =
        titleMatch &&
        titleMatch[1].trim() === 'Instagram' &&
        !html.includes('xig_polaris_media') &&
        !html.includes('xdt_api__v1__clips');

      if (
        isGenericInstagramTitle ||
        html.includes('Login • Instagram') ||
        html.includes('data-react-helmet="true">Login') ||
        (html.includes('/accounts/login/?next=') && !html.includes('xig_polaris_media') && !html.includes('xdt_api__v1__clips'))
      ) {
        return {
          success: false,
          provider: this.providerName,
          status: 'LOGIN_GATED',
          reels: [],
          hasTraversedAllPages: false,
          error: 'Instagram profile HTML indicates login authentication is required (unauthenticated client shell served).',
        };
      }

      // Parse public HTML for Reels metadata
      return this.parseProfileReelsFromHtml(html, cleanUsername, options?.maxItems);
    } catch (err) {
      const msg = (err as Error).message || String(err);
      return {
        success: false,
        provider: this.providerName,
        status: 'FAILED',
        reels: [],
        hasTraversedAllPages: false,
        error: `Public web discovery request failed: ${msg}`,
      };
    }
  }

  /**
   * Extracts Reels and profile metadata from SSR JSON payloads or JSON-LD
   */
  public parseProfileReelsFromHtml(
    html: string,
    expectedUsername: string,
    maxItems?: number
  ): BackfillDiscoveryResult {
    const candidates: DiscoveredReelCandidate[] = [];
    const seenShortcodes = new Set<string>();
    let hasNextPage = false;
    let endCursor: string | undefined = undefined;
    let displayName: string | undefined = undefined;
    let avatarUrl: string | undefined = undefined;

    // Pattern 1: <script type="application/json" data-sjs>...</script>
    const sjsRegex = /<script[^>]*type="application\/json"[^>]*data-sjs[^>]*>([\s\S]*?)<\/script>/gi;
    let sjsMatch: RegExpExecArray | null;

    while ((sjsMatch = sjsRegex.exec(html)) !== null) {
      const scriptBody = sjsMatch[1];
      if (!scriptBody.includes('shortcode') && !scriptBody.includes('code') && !scriptBody.includes('clips')) {
        continue;
      }

      try {
        const parsed = JSON.parse(scriptBody);

        // Check for clips connections (xdt_api__v1__clips__user__connection_v2)
        const clipsConnections = findNestedObjects(parsed, 'xdt_api__v1__clips__user__connection_v2');
        for (const conn of clipsConnections) {
          if (!conn || typeof conn !== 'object') continue;
          if (conn.page_info) {
            hasNextPage = Boolean(conn.page_info.has_next_page);
            endCursor = conn.page_info.end_cursor;
          }
          const edges = Array.isArray(conn.edges) ? conn.edges : [];
          for (const edge of edges) {
            const node = edge.node?.media || edge.node;
            if (!node || typeof node !== 'object') continue;
            const code = node.code || node.shortcode;
            if (typeof code === 'string' && code.length > 3 && !seenShortcodes.has(code)) {
              seenShortcodes.add(code);
              const takenAt = typeof node.taken_at === 'number'
                ? node.taken_at * 1000
                : (typeof node.taken_at_timestamp === 'number' ? node.taken_at_timestamp * 1000 : Date.now());

              const caption =
                node.caption?.text ||
                (typeof node.caption === 'string' ? node.caption : undefined);

              const mediaUrl =
                node.video_versions?.[0]?.url ||
                (typeof node.video_url === 'string' ? node.video_url : undefined);

              const thumb =
                node.image_versions2?.candidates?.[0]?.url ||
                (typeof node.display_url === 'string' ? node.display_url : undefined);

              candidates.push({
                shortcode: code,
                canonicalUrl: `https://www.instagram.com/reel/${code}/`,
                publishedAt: takenAt,
                caption,
                mediaUrl,
                thumbnailUrl: thumb,
                durationSeconds: typeof node.video_duration === 'number' ? node.video_duration : undefined,
              });
            }
          }
        }

        // Check for timeline media edges (edge_owner_to_timeline_media)
        const timelineMediaList = findNestedObjects(parsed, 'edge_owner_to_timeline_media');
        for (const tm of timelineMediaList) {
          if (!tm || typeof tm !== 'object') continue;
          if (tm.page_info) {
            hasNextPage = Boolean(tm.page_info.has_next_page);
            endCursor = tm.page_info.end_cursor;
          }
          const edges = Array.isArray(tm.edges) ? tm.edges : [];
          for (const edge of edges) {
            const node = edge.node;
            if (!node || typeof node !== 'object') continue;
            // Only video or Reel items
            if (node.is_video === false && !node.video_versions) continue;

            const code = node.shortcode || node.code;
            if (typeof code === 'string' && code.length > 3 && !seenShortcodes.has(code)) {
              seenShortcodes.add(code);
              const takenAt = typeof node.taken_at_timestamp === 'number'
                ? node.taken_at_timestamp * 1000
                : Date.now();

              const captionText =
                node.edge_media_to_caption?.edges?.[0]?.node?.text ||
                (typeof node.caption === 'string' ? node.caption : undefined);

              candidates.push({
                shortcode: code,
                canonicalUrl: `https://www.instagram.com/reel/${code}/`,
                publishedAt: takenAt,
                caption: captionText,
                thumbnailUrl: node.display_url || node.thumbnail_src,
                durationSeconds: typeof node.video_duration === 'number' ? node.video_duration : undefined,
                mediaResolutionStatus: 'SOURCE_REQUIRED',
                sourceType: 'PUBLIC_PROFILE',
                provenanceKind: 'GENUINE_INSTAGRAM_DISCOVERY',
              });
            }
          }
        }

        // Profile info
        const userObjects = findNestedObjects(parsed, 'user');
        for (const u of userObjects) {
          if (u && typeof u === 'object' && typeof u.username === 'string') {
            if (u.username.toLowerCase() === expectedUsername) {
              displayName = u.full_name || u.name || undefined;
              avatarUrl = u.profile_pic_url || u.profile_pic_url_hd || undefined;
              break;
            }
          }
        }
      } catch {
        // Skip unparseable JSON fragment
      }
    }

    // Pattern 2: JSON-LD structured data
    const jsonLdRegex = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
    let ldMatch: RegExpExecArray | null;
    while ((ldMatch = jsonLdRegex.exec(html)) !== null) {
      try {
        const ld = JSON.parse(ldMatch[1]);
        if (ld && typeof ld === 'object') {
          if (ld['@type'] === 'ProfilePage' || ld['@type'] === 'Person') {
            displayName = ld.name || displayName;
            avatarUrl = ld.image || avatarUrl;
          }
        }
      } catch {
        // Ignore
      }
    }

    // Sort newest to oldest
    candidates.sort((a, b) => b.publishedAt - a.publishedAt);

    const sliced = maxItems ? candidates.slice(0, maxItems) : candidates;

    if (sliced.length === 0) {
      return {
        success: false,
        provider: this.providerName,
        status: 'FAILED',
        reels: [],
        hasTraversedAllPages: false,
        error: `No public Reels discovered on @${expectedUsername}'s profile page. Profile may have zero public reels or requires authentication.`,
      };
    }

    return {
      success: true,
      provider: this.providerName,
      status: 'DISCOVERED',
      reels: sliced,
      profileInfo: {
        username: expectedUsername,
        displayName,
        avatarUrl,
      },
      hasTraversedAllPages: !hasNextPage, // Only true if the provider confirms no next page
      cursor: endCursor,
    };
  }
}
