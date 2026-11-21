/**
 * RemoteReclipBackfillProvider.ts
 *
 * Provider B: Remote ReClip / yt-dlp Microservice Resolver.
 *
 * Strict Compliance:
 * - Uses remote HTTP service rather than local binaries or child_process on Cloudflare Workers.
 * - Does not assume service is configured or operational.
 * - Never introduces paid endpoints or paid fallback services (zero budget).
 * - Reports UNCONFIGURED or DOWN gracefully with zero crashing.
 */

import { IBackfillDiscoveryProvider, BackfillDiscoveryResult } from './types';
import { DiscoveredReelCandidate } from '@/types/backfill';

export class RemoteReclipBackfillProvider implements IBackfillDiscoveryProvider {
  readonly providerName = 'REMOTE_RESOLVER';

  async discoverReels(
    profileUrl: string,
    username: string,
    options?: { maxItems?: number; serviceUrl?: string }
  ): Promise<BackfillDiscoveryResult> {
    const serviceUrl =
      options?.serviceUrl ||
      process.env.BACKFILL_RESOLVER_SERVICE_URL ||
      process.env.RECLIP_SERVICE_URL;

    if (!serviceUrl) {
      return {
        success: false,
        provider: this.providerName,
        status: 'FAILED',
        reels: [],
        hasTraversedAllPages: false,
        error:
          'Remote resolver microservice URL (BACKFILL_RESOLVER_SERVICE_URL) is not configured in environment.',
      };
    }

    try {
      const endpoint = new URL('/api/resolve-profile', serviceUrl).toString();
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 20000);

      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            profileUrl,
            username,
            maxItems: options?.maxItems || 50,
          }),
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timeout);
      }

      if (!response.ok) {
        return {
          success: false,
          provider: this.providerName,
          status: 'FAILED',
          reels: [],
          hasTraversedAllPages: false,
          error: `Remote resolver service returned HTTP ${response.status}: ${response.statusText}`,
        };
      }

      const data = (await response.json()) as {
        success?: boolean;
        reels?: Array<{
          shortcode: string;
          canonicalUrl?: string;
          publishedAt?: number;
          caption?: string;
          mediaUrl?: string;
          thumbnailUrl?: string;
          durationSeconds?: number;
        }>;
        displayName?: string;
        avatarUrl?: string;
        hasTraversedAllPages?: boolean;
        error?: string;
      };

      if (!data.success || !Array.isArray(data.reels) || data.reels.length === 0) {
        return {
          success: false,
          provider: this.providerName,
          status: 'FAILED',
          reels: [],
          hasTraversedAllPages: false,
          error: data.error || 'Remote resolver returned 0 reels.',
        };
      }

      const candidates: DiscoveredReelCandidate[] = data.reels.map((r) => ({
        shortcode: r.shortcode,
        canonicalUrl: r.canonicalUrl || `https://www.instagram.com/reel/${r.shortcode}/`,
        publishedAt: r.publishedAt || Date.now(),
        caption: r.caption,
        mediaUrl: r.mediaUrl,
        thumbnailUrl: r.thumbnailUrl,
        durationSeconds: r.durationSeconds,
      }));

      // Sort newest to oldest
      candidates.sort((a, b) => b.publishedAt - a.publishedAt);

      return {
        success: true,
        provider: this.providerName,
        status: 'DISCOVERED',
        reels: candidates,
        profileInfo: {
          username,
          displayName: data.displayName,
          avatarUrl: data.avatarUrl,
        },
        hasTraversedAllPages: Boolean(data.hasTraversedAllPages),
      };
    } catch (err) {
      const msg = (err as Error).message || String(err);
      return {
        success: false,
        provider: this.providerName,
        status: 'FAILED',
        reels: [],
        hasTraversedAllPages: false,
        error: `Remote resolver microservice request failed: ${msg}`,
      };
    }
  }
}
