/**
 * types.ts
 *
 * Discovery provider interfaces and candidate definitions for non-Meta backfill engine.
 */

import { DiscoveredReelCandidate, BackfillDiscoveryStatus } from '@/types/backfill';

export interface BackfillDiscoveryResult {
  success: boolean;
  provider: string;
  status: BackfillDiscoveryStatus;
  reels: DiscoveredReelCandidate[];
  profileInfo?: {
    username: string;
    displayName?: string;
    avatarUrl?: string;
  };
  hasTraversedAllPages: boolean;
  cursor?: string;
  error?: string;
}

export interface BackfillDiscoveryOptions {
  maxItems?: number;
  customHtml?: string;
  manifestJson?: string;
  manifestUrl?: string;
  candidates?: DiscoveredReelCandidate[];
  serviceUrl?: string;
}

export interface IBackfillDiscoveryProvider {
  readonly providerName: string;
  discoverReels(
    profileUrl: string,
    username: string,
    options?: BackfillDiscoveryOptions
  ): Promise<BackfillDiscoveryResult>;
}
