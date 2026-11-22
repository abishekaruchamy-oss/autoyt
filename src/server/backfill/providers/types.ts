/**
 * providers/types.ts
 *
 * Discovery provider interfaces and candidate definitions for non-Meta backfill engine.
 */

import {
  DiscoveredReelCandidate,
  BackfillDiscoveryStatus,
  IngestionSourceType,
  IngestionProvenanceKind,
} from '@/types/backfill';

export interface SourceEvaluationEntry {
  sourceType: IngestionSourceType;
  attempted: boolean;
  success: boolean;
  reason?: string;
  reelsCount?: number;
  source?: string;
  evaluated?: boolean;
  available?: boolean;
  itemsFound?: number;
}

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
  selectedSource?: IngestionSourceType;
  sourceEvaluations?: SourceEvaluationEntry[];
  sourceType?: IngestionSourceType;
  provenanceKind?: IngestionProvenanceKind;
  diagnostics?: Record<string, any>;
  sourceSelectionReport?: SourceEvaluationEntry[];
}

export interface BackfillDiscoveryOptions {
  maxItems?: number;
  customHtml?: string;
  isSynthetic?: boolean;
  // Source A: Creator original media
  directVideoUrl?: string;
  // Source B: Google Drive
  driveFileId?: string;
  driveFolderId?: string;
  driveFileIds?: string[];
  googleAccessToken?: string;
  // Source C: Instagram export
  exportJson?: string;
  exportUrl?: string;
  // Source D: Manifest & candidate lists
  manifestJson?: string;
  manifestUrl?: string;
  candidates?: DiscoveredReelCandidate[];
  // Source E / Remote service
  serviceUrl?: string;
  // Strategy
  sourceSelectionStrategy?:
    | 'AUTO'
    | 'AUTOMATIC_FALLBACK'
    | 'CREATOR_ORIGINAL_MEDIA'
    | 'GOOGLE_DRIVE_CONTENT'
    | 'INSTAGRAM_EXPORT'
    | 'CREATOR_MANIFEST'
    | 'PUBLIC_PROFILE';
}

export interface IBackfillDiscoveryProvider {
  readonly providerName: string;
  discoverReels(
    profileUrl: string,
    username: string,
    options?: BackfillDiscoveryOptions
  ): Promise<BackfillDiscoveryResult>;
}
