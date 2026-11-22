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
import { isValidPublicMediaUrl } from '@/server/media/streamValidation';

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

      // If a manifestUrl is provided and manifestJson is absent, fetch with bounded 8s timeout and SSRF check
      if (!items.length && !manifestRaw && options?.manifestUrl) {
        const urlValidation = isValidPublicMediaUrl(options.manifestUrl);
        if (!urlValidation.isValid) {
          return {
            success: false,
            provider: this.providerName,
            status: 'FAILED',
            reels: [],
            hasTraversedAllPages: false,
            error: `Manifest URL rejected by SSRF guard: ${urlValidation.error || 'Disallowed host'}`,
          };
        }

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
        let parsed: any;
        try {
          parsed = JSON.parse(manifestRaw);
        } catch (jsonErr) {
          return {
            success: false,
            provider: this.providerName,
            status: 'FAILED',
            reels: [],
            hasTraversedAllPages: false,
            error: `Manifest JSON parsing failed: ${(jsonErr as Error).message}`,
          };
        }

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
              const directUrl =
                item.mediaUrl ||
                item.directVideoUrl ||
                item.videoUrl ||
                item.video_url ||
                item.source_url;

              const isSynthetic =
                item.provenanceKind === 'SYNTHETIC_TEST_FIXTURE' ||
                item.isSynthetic === true ||
                Boolean(options?.isSynthetic);

              return {
                shortcode: sc,
                canonicalUrl:
                  item.canonicalUrl ||
                  item.url ||
                  (sc ? `https://www.instagram.com/reel/${sc}/` : ''),
                publishedAt: pubMs,
                caption: item.caption || item.title || item.text,
                mediaUrl: directUrl,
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
                mediaResolutionStatus: directUrl ? ('RESOLVED' as const) : ('SOURCE_REQUIRED' as const),
                sourceType: 'CREATOR_MANIFEST' as const,
                provenanceKind: isSynthetic ? ('SYNTHETIC_TEST_FIXTURE' as const) : ('OWNER_MANIFEST_ENTRY' as const),
                sha256Checksum: item.sha256Checksum || item.sha256_checksum || item.checksum,
                expectedSizeBytes: item.expectedSizeBytes || item.size_bytes || item.file_size,
              };
            })
            .filter((c: DiscoveredReelCandidate) => Boolean(c.shortcode));
        }
      }

      // If items came directly via options.candidates, enforce proper provenance tag
      if (items.length > 0) {
        items = items.map((c) => ({
          ...c,
          sourceType: c.sourceType || 'CREATOR_MANIFEST',
          provenanceKind:
            c.provenanceKind ||
            (options?.isSynthetic ? 'SYNTHETIC_TEST_FIXTURE' : 'OWNER_MANIFEST_ENTRY'),
          mediaResolutionStatus: c.mediaUrl ? ('RESOLVED' as const) : (c.mediaResolutionStatus || 'SOURCE_REQUIRED'),
        }));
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
