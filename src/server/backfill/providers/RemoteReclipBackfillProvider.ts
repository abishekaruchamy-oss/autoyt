/**
 * RemoteReclipBackfillProvider.ts
 *
 * Provider B: Remote ReClip Microservice / Headless Instagram Backfill Provider.
 *
 * Strict Compliance:
 * - Calls designated remote resolver service via HTTP API.
 * - Extracts structured profile metadata and historical Reels.
 * - Never bypasses authentication or violates terms.
 * - Bounded timeouts with clean abort handling.
 */

import { IBackfillDiscoveryProvider, BackfillDiscoveryResult, BackfillDiscoveryOptions } from './types';
import { DiscoveredReelCandidate } from '@/types/backfill';

export class RemoteReclipBackfillProvider implements IBackfillDiscoveryProvider {
  readonly providerName = 'REMOTE_RECLIP';

  async discoverReels(
    profileUrl: string,
    username: string,
    options?: BackfillDiscoveryOptions
  ): Promise<BackfillDiscoveryResult> {
    const serviceUrl = options?.serviceUrl || process.env.BACKFILL_RESOLVER_SERVICE_URL;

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
      const timeout = setTimeout(() => controller.abort(), 8000);

      let data: {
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
        cursor?: string;
        error?: string;
      };

      try {
        const response = await fetch(endpoint, {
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

        data = (await response.json()) as any;
      } finally {
        clearTimeout(timeout);
      }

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
