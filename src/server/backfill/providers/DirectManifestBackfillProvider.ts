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

import { IBackfillDiscoveryProvider, BackfillDiscoveryResult, BackfillDiscoveryOptions } from './types';
import { DiscoveredReelCandidate } from '@/types/backfill';

export class DirectManifestBackfillProvider implements IBackfillDiscoveryProvider {
  readonly providerName = 'DIRECT_MANIFEST';

  async discoverReels(
    profileUrl: string,
    username: string,
    options?: BackfillDiscoveryOptions & { manifestUrl?: string }
  ): Promise<BackfillDiscoveryResult> {
    try {
      let items: DiscoveredReelCandidate[] = options?.candidates ? [...options.candidates] : [];
      let manifestRaw = options?.manifestJson;

      // If a manifestUrl is provided and manifestJson is absent, fetch with bounded 8s timeout
      if (!items.length && !manifestRaw && options?.manifestUrl) {
        try {
          const resp = await fetch(options.manifestUrl, {
            signal: AbortSignal.timeout(8000),
            headers: { Accept: 'application/json, text/plain, */*' },
          });
          if (!resp.ok) {
            return {
              success: false,
              provider: this.providerName,
              status: 'FAILED',
              reels: [],
              hasTraversedAllPages: false,
              error: `Failed to fetch authorized manifest URL: HTTP ${resp.status} ${resp.statusText}`,
            };
          }
          manifestRaw = await resp.text();
        } catch (fetchErr) {
          return {
            success: false,
            provider: this.providerName,
            status: 'FAILED',
            reels: [],
            hasTraversedAllPages: false,
            error: `Network error fetching authorized manifest: ${(fetchErr as Error).message}`,
          };
        }
      }

      if (!items.length && manifestRaw) {
        const parsed = JSON.parse(manifestRaw);
        const rawList = Array.isArray(parsed)
          ? parsed
          : (parsed.reels || parsed.candidates || parsed.items || parsed.media || []);

        if (Array.isArray(rawList)) {
          items = rawList
            .map((item: any) => {
              const rawPub = item.publishedAt ?? item.published_at ?? item.timestamp ?? item.taken_at_timestamp;
              let pubMs = Date.now();
              if (typeof rawPub === 'number') {
                pubMs = rawPub < 1e11 ? rawPub * 1000 : rawPub;
              } else if (typeof rawPub === 'string') {
                const parsedDate = Date.parse(rawPub);
                if (!isNaN(parsedDate)) pubMs = parsedDate;
              }

              const sc = item.shortcode || item.id || item.code;
              return {
                shortcode: sc,
                canonicalUrl:
                  item.canonicalUrl ||
                  item.url ||
                  (sc ? `https://www.instagram.com/reel/${sc}/` : ''),
                publishedAt: pubMs,
                caption: item.caption || item.title || item.text,
                mediaUrl:
                  item.mediaUrl ||
                  item.directVideoUrl ||
                  item.videoUrl ||
                  item.video_url ||
                  item.source_url,
                thumbnailUrl:
                  item.thumbnailUrl ||
                  item.thumbnail_url ||
                  item.thumbnail ||
                  item.display_url,
                durationSeconds:
                  item.durationSeconds ||
                  item.duration_seconds ||
                  item.duration ||
                  item.video_duration,
              };
            })
            .filter((c: DiscoveredReelCandidate) => Boolean(c.shortcode));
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
