import type { MediaResolutionStatus } from './index';
/**
 * types/backfill.ts
 *
 * Strongly-typed definitions for the Persistent Instagram Profile-to-YouTube Shorts
 * Backfill Engine.
 */

export type BackfillAuthorizationStatus = 'AUTHORIZED' | 'PENDING' | 'BLOCKED';
export type BackfillDiscoveryStatus =
  | 'PENDING'
  | 'IN_PROGRESS'
  | 'DISCOVERED'
  | 'LOGIN_GATED'
  | 'RATE_LIMITED'
  | 'FAILED'
  | 'SOURCE_REQUIRED'
  | 'SOURCE_VALIDATION_FAILED'
  | 'EXPORT_UNSUPPORTED';

export type BackfillQueueType = 'HISTORICAL' | 'NEW_ARRIVAL' | 'RETRY';

export type BackfillProcessingStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SKIPPED'
  | 'QUOTA_EXHAUSTED'
  | 'BLOCKED';

export type BackfillCheckpointStatus = 'IDLE' | 'PROCESSING' | 'PAUSED' | 'COMPLETED' | 'ERROR';
export type BackfillRunStatus = 'RUNNING' | 'COMPLETED' | 'PAUSED_QUOTA' | 'FAILED';
export type BackfillAttemptOutcome = 'SUCCESS' | 'FAILED' | 'UNCERTAIN_RECONCILED' | 'ABORTED';
export type BackfillProviderStatus = 'HEALTHY' | 'DEGRADED' | 'DOWN' | 'UNCONFIGURED';

export type IngestionSourceType =
  | 'CREATOR_ORIGINAL_MEDIA' // Source A: Direct owner video file or approved source asset
  | 'GOOGLE_DRIVE_CONTENT'   // Source B: Authorized Google Drive video or folder
  | 'INSTAGRAM_EXPORT'       // Source C: Creator-authorized Instagram ZIP/JSON export
  | 'CREATOR_MANIFEST'       // Source D: Creator-authorized structured manifest
  | 'PUBLIC_PROFILE'         // Source E: Public profile web discovery
  | 'PUBLIC_PROFILE_WEB'     // Source E alias: Anonymous public web diagnostic
  | 'SYNTHETIC_TEST_FIXTURE';// Explicitly isolated test fixtures

export type IngestionProvenanceKind =
  | 'GENUINE_INSTAGRAM_DISCOVERY'
  | 'OWNER_MANIFEST_ENTRY'
  | 'OWNER_MEDIA_FILE'
  | 'IMPORTED_EXPORT_ENTRY'
  | 'SYNTHETIC_TEST_FIXTURE';


export interface BackfillProfile {
  id: string;
  profile_url: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  authorization_status: BackfillAuthorizationStatus;
  authorization_text: string | null;
  authorized_by: string | null;
  authorized_at: string | null;
  discovery_status: BackfillDiscoveryStatus;
  discovery_provider: string | null;
  is_active: boolean;
  is_paused: boolean;
  total_reels_discovered: number;
  last_discovered_at: string | null;
  last_error: string | null;
  selected_source?: IngestionSourceType | null;
  source_diagnostics?: string | null;
  youtube_channel_id?: string | null;
  created_at: string;
  updated_at: string;
}

export interface BackfillReel {
  id: string;
  profile_id: string;
  shortcode: string;
  canonical_url: string;
  caption: string | null;
  published_at: number; // Unix epoch ms
  published_at_iso: string | null;
  thumbnail_url: string | null;
  duration_seconds: number | null;
  discovery_provider: string;
  queue_type: BackfillQueueType;
  historical_position: number | null; // 1-based index (1 = newest)
  processing_status: BackfillProcessingStatus;
  authorization_status: BackfillAuthorizationStatus;
  retry_count: number;
  max_retries: number;
  youtube_video_id: string | null;
  youtube_video_url: string | null;
  youtube_privacy_status: string;
  drive_file_id: string | null;
  drive_file_url: string | null;
  media_source_url: string | null;
  source_type?: IngestionSourceType | null;
  provenance_kind?: IngestionProvenanceKind | null;
  sha256_checksum?: string | null;
  last_error: string | null;
  lease_token: string | null;
  lease_expires_at: number | null;
  processed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BackfillCheckpoint {
  profile_id: string;
  last_completed_position: number;
  current_processing_reel_id: string | null;
  total_inventory_count: number;
  status: BackfillCheckpointStatus;
  last_successful_upload_at: string | null;
  next_scheduled_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BackfillDailyUsage {
  id: string;
  profile_id: string;
  usage_date: string; // YYYY-MM-DD
  upload_count: number;
  max_daily_limit: number;
  created_at: string;
  updated_at: string;
}

export interface BackfillRun {
  id: string;
  profile_id: string;
  run_date: string;
  start_position: number | null;
  end_position: number | null;
  items_attempted: number;
  items_succeeded: number;
  items_failed: number;
  status: BackfillRunStatus;
  error_details: string | null;
  started_at: string;
  finished_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface BackfillUploadAttempt {
  id: string;
  reel_id: string;
  profile_id: string;
  attempt_number: number;
  attempted_at: string;
  outcome: BackfillAttemptOutcome;
  youtube_video_id: string | null;
  youtube_status_code: number | null;
  error_message: string | null;
  created_at: string;
}

export interface BackfillProviderHealth {
  provider_name: string;
  status: BackfillProviderStatus;
  last_checked_at: string;
  last_error: string | null;
  total_calls: number;
  failed_calls: number;
  success_rate_percent: number;
  created_at: string;
  updated_at: string;
}

export interface DiscoveredReelCandidate {
  shortcode: string;
  canonicalUrl: string;
  publishedAt: number;
  caption?: string;
  thumbnailUrl?: string;
  mediaUrl?: string;
  directVideoUrl?: string;
  durationSeconds?: number;
  mediaResolutionStatus?: MediaResolutionStatus;
  sourceType?: IngestionSourceType;
  sourceProvider?: string;
  provenanceKind?: IngestionProvenanceKind;
  ownerIdentity?: string;
  sha256Checksum?: string;
  expectedSizeBytes?: number;
  driveFileId?: string;
  isSynthetic?: boolean;
}

export interface BackfillProfileSubmissionPayload {
  profileUrl: string;
  confirmedRights: boolean;
  rightsEvidence?: string;
  authorizationText?: string;
  operatorIdentity?: string;
  maxUploadsPerDay?: number;
  manifestJson?: string;
  manifestUrl?: string;
  candidates?: DiscoveredReelCandidate[];
  directVideoUrl?: string;
  driveFolderId?: string;
  driveFileIds?: string[];
  exportJson?: string;
  exportUrl?: string;
  sourceSelectionStrategy?:
    | 'AUTO'
    | 'AUTOMATIC_FALLBACK'
    | 'CREATOR_ORIGINAL_MEDIA'
    | 'GOOGLE_DRIVE_CONTENT'
    | 'INSTAGRAM_EXPORT'
    | 'CREATOR_MANIFEST'
    | 'PUBLIC_PROFILE';
}

export interface BackfillDashboardSummary {
  profile: BackfillProfile | null;
  checkpoint: BackfillCheckpoint | null;
  todayUsage: {
    upload_count: number;
    max_daily_limit: number;
    usage_date: string;
  };
  totalDiscovered: number;
  historicalInventoryCount: number;
  completedCount: number;
  failedCount: number;
  nextReel: BackfillReel | null;
  currentReel: BackfillReel | null;
  recentReels: BackfillReel[];
  providerHealth: BackfillProviderHealth[];
  lastSuccessfulUploadAt: string | null;
  nextScheduledTime: string | null;
  // Comprehensive diagnostic counts
  profilesSubmittedCount?: number;
  reelsDiscoveredCount?: number;
  reelsWithMetadataCount?: number;
  authorizedMediaCount?: number;
  mediaArchivedCount?: number;
  waitingForMediaCount?: number;
  queuedReelsCount?: number;
  successfullyUploadedCount?: number;
  failedReelsCount?: number;
  newArrivalsCount?: number;
  provenanceBreakdown?: {
    genuineInstagramCount: number;
    ownerManifestCount: number;
    ownerMediaFilesCount: number;
    importedExportCount: number;
    syntheticFixtureCount: number;
    bySource: {
      creatorOriginalMedia: number;
      googleDriveContent: number;
      instagramExport: number;
      creatorManifest: number;
      publicProfile: number;
    };
  };
}
