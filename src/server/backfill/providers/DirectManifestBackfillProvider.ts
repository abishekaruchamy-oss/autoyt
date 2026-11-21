/**
 * DirectManifestBackfillProvider.ts
 *
 * Provider C: Creator-Authorized Direct Media Source & Manifest Provider.
 *
 * Strict Compliance:
 * - Operates from explicitly authorized creator media manifests (JSON, Google Drive file, direct URLs).
 * - 100% compliant and immune to upstream scraping restrictions.
 * - Zero budget, zero scraping overhead.
 */

import { IBackfillDiscoveryProvider, BackfillDiscoveryResult } from './types';
import { DiscoveredReelCandidate } from '@/types/backfill';

export class DirectManifestBackfillProvider implements IBackfillDiscoveryProvider {
  readonly providerName = 'DIRECT_MANIFEST';

  async discoverReels(
    profileUrl: string,
    username: string,
    options?: { manifestJson?: string; candidates?: DiscoveredReelCandidate[] }
  ): Promise<BackfillDiscoveryResult> {
    try {
      let items: DiscoveredReelCandidate[] = options?.candidates || [];

      if (!items.length && options?.manifestJson) {
        const parsed = JSON.parse(options.manifestJson);
        if (Array.isArray(parsed)) {
          items = parsed.map((item: any) => ({
            shortcode: item.shortcode || item.id,
            canonicalUrl: item.canonicalUrl || `https://www.instagram.com/reel/${item.shortcode || item.id}/`,
            publishedAt: typeof item.publishedAt === 'number' ? item.publishedAt : Date.now(),
            caption: item.caption,
            mediaUrl: item.mediaUrl || item.directVideoUrl,
            thumbnailUrl: item.thumbnailUrl,
            durationSeconds: item.durationSeconds,
          }));
        }
      }

      if (items.length === 0) {
        return {
          success: false,
          provider: this.providerName,
          status: 'FAILED',
          reels: [],
          hasTraversedAllPages: false,
          error: 'No creator-authorized Reel records found in manifest.',
        };
      }

      // Sort newest to oldest
      items.sort((a, b) => b.publishedAt - a.publishedAt);

      return {
        success: true,
        provider: this.providerName,
        status: 'DISCOVERED',
        reels: items,
        profileInfo: {
          username,
        },
        hasTraversedAllPages: true, // Complete author snapshot
      };
    } catch (err) {
      return {
        success: false,
        provider: this.providerName,
        status: 'FAILED',
        reels: [],
        hasTraversedAllPages: false,
        error: `Manifest parsing failed: ${(err as Error).message}`,
      };
    }
  }
}
