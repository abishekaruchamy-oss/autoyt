export type ProfileMonitoringStatus =
  | 'ACTIVE'
  | 'PAUSED'
  | 'RESTRICTED'
  | 'NOT_FOUND'
  | 'ERROR';

// Retained for backward compatibility during migration
export type AccountStatus = 'ACTIVE' | 'EXPIRED' | 'DISCONNECTED' | 'ERROR';

export type JobStatus =
  // Phase 11.0 Durable Stage-Based Pipeline
  | 'RECEIVED'
  | 'VALIDATING_URL'
  | 'CHECKING_RIGHTS_POLICY'
  | 'RESOLVING_CREATOR'
  | 'RESOLVING_MEDIA'
  | 'VALIDATING_MEDIA'
  | 'MEDIA_AVAILABLE'
  | 'ARCHIVING_TO_DRIVE'
  | 'VERIFYING_DRIVE_ARCHIVE'
  | 'STORED_IN_DRIVE'
  | 'PREPARING_YOUTUBE_METADATA'
  | 'UPLOADING_TO_YOUTUBE'
  | 'VERIFYING_YOUTUBE_PUBLICATION'
  | 'COMPLETED'
  | 'FAILED'
  | 'AMBIGUOUS_UPLOAD'
  | 'WAITING_FOR_AUTHORIZED_MEDIA'
  // Legacy aliases retained for compatibility
  | 'SUBMITTED'
  | 'VALIDATING'
  | 'VERIFYING_UPLOAD'
  | 'DETECTED'
  | 'DOWNLOADING'
  | 'STORED_DRIVE'
  | 'RETRYING';

export type PublishingVisibility = 'public' | 'unlisted' | 'private';

export interface ReelSubmissionPayload {
  reelUrl: string;
  directVideoUrl?: string;
  driveFileId?: string;
  captionOverride?: string;
  visibility?: PublishingVisibility;
  confirmedRights?: boolean;
  sandbox?: boolean;
}

export interface OperatorRightsDeclaration {
  id: string;
  operator_identity: string;
  policy_version: string;
  status: 'ACTIVE' | 'REVOKED';
  declaration_text: string;
  declared_at: string;
  revoked_at: string | null;
  updated_at: string;
}

/**
 * Public Monitored Instagram Profile (Phase 1.1)
 * No OAuth, no passwords, no tokens.
 */
export interface MonitoredProfile {
  id: string; // Internal UUID
  profile_url: string; // e.g. https://www.instagram.com/example_creator/
  username: string; // Extracted clean username
  display_name: string;
  avatar_url: string;
  status: ProfileMonitoringStatus;
  status_reason: string; // Explains accessibility state honestly (e.g. "Public profile accessible", "Login wall encountered")
  is_active_source: boolean; // Currently selected active source for automation pipeline
  last_checked_at: string | null;
  reels_detected_count: number;
  created_at: string;
  updated_at: string;
}

/**
 * Legacy InstagramAccount structure (maintained for non-breaking compatibility)
 */
export interface InstagramAccount {
  id: string;
  instagram_user_id: string;
  username: string;
  name: string;
  profile_picture_url: string;
  access_token_encrypted?: string;
  token_expires_at: string;
  status: AccountStatus;
  is_active: boolean;
  last_synced_at: string | null;
  followers_count: number;
  media_count: number;
  created_at: string;
  updated_at: string;
}

export interface AutomationSettings {
  id: string;
  is_enabled: boolean;
  active_account_id: string | null; // Profile / Account ID selected for active processing
  polling_interval_minutes: number;
  last_successful_check: string | null;
  is_running: boolean;
  lock_acquired_at: string | null;
  max_uploads_per_day: number;
  default_visibility: PublishingVisibility;
  drive_folder_id: string;
  drive_folder_name: string;
  created_at: string;
  updated_at: string;
}

export interface Reel {
  id: string;
  profile_id?: string;
  instagram_account_id?: string;
  instagram_media_id: string;
  caption: string;
  permalink: string;
  media_url: string;
  thumbnail_url: string;
  duration_seconds?: number;
  timestamp: string;
  created_at: string;
}

export interface UploadJob {
  id: string;
  reel_id: string;
  instagram_account_id: string; // Links to monitored profile or account
  account_username: string;
  caption: string;
  thumbnail_url: string;
  original_reel_url: string;
  drive_file_id: string | null;
  drive_file_url: string | null;
  youtube_video_id: string | null;
  youtube_video_url: string | null;
  encrypted_youtube_upload_session_uri?: string | null;
  status: JobStatus;
  error_details: string | null;
  retry_count: number;
  max_retries: number;
  detected_at: string;
  completed_at: string | null;
  shortcode?: string;
  rights_confirmed?: boolean;
  media_source_type?: string;
  resolved_provider?: string | null;
  media_duration_seconds?: number | null;
  media_size_bytes?: number | null;
  youtube_privacy_status?: string | null;
  stage_retries_json?: string | null;
  youtube_title?: string | null;
  youtube_description?: string | null;
  youtube_tags_json?: string | null;
  bulk_batch_id?: string | null;
  bulk_item_id?: string | null;
  created_at: string;
  updated_at: string;
}

export type ActivityEventType =
  | 'PROFILE_ADDED'
  | 'PROFILE_PAUSED'
  | 'PROFILE_RESUMED'
  | 'PROFILE_CHECKED'
  | 'PROFILE_REMOVED'
  | 'ACCOUNT_CONNECTED'
  | 'ACCOUNT_SWITCHED'
  | 'ACCOUNT_DISCONNECTED'
  | 'SYNC_TRIGGERED'
  | 'REEL_DETECTED'
  | 'DRIVE_UPLOAD'
  | 'YOUTUBE_UPLOAD'
  | 'UPLOAD_FAILED'
  | 'JOB_RETRIED'
  | 'TOKEN_EXPIRING'
  | 'SETTINGS_UPDATED';

export interface ActivityLog {
  id: string;
  event_type: ActivityEventType;
  message: string;
  account_username?: string;
  details?: Record<string, unknown>;
  created_at: string;
}

export interface StoredGoogleCredentials {
  encryptedAccessToken: string;
  encryptedRefreshToken?: string;
  expiresAt: number;
  email: string;
  channelId?: string;
  channelTitle?: string;
  updatedAt?: string;
}

export type GoogleOAuthService = 'drive' | 'youtube';

export interface StoredGoogleServiceCredentials {
  service: GoogleOAuthService;
  encryptedAccessToken: string;
  encryptedRefreshToken?: string;
  expiresAt: number;
  email: string;
  channelId?: string;
  channelTitle?: string;
  scope?: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface StorageMetrics {
  connected: boolean;
  available: boolean;
  used_bytes: number | null;
  total_bytes: number | null;
  used_formatted: string;
  total_formatted: string;
  percentage: number | null;
  reels_stored: number | null;
  folder_name: string;
  source?: 'google_drive_api' | 'unavailable';
  note?: string;
}

export interface ExecutionReadiness {
  ready_for_live_upload: boolean;
  google_drive_connected: boolean;
  youtube_connected: boolean;
  google_oauth_tokens_available: boolean;
  active_profile_configured: boolean;
  automation_enabled: boolean;
  daily_uploads_used: number;
  daily_upload_limit: number;
  blocking_reasons: string[];
}

export interface DashboardMetrics {
  total_profiles: number;
  active_profiles_count: number;
  active_profile: MonitoredProfile | null;
  // Legacy aliases for backward compatibility
  total_accounts: number;
  active_accounts_count: number;
  active_account: InstagramAccount | null;
  total_reels_detected: number;
  reels_detected_today: number;
  total_videos_uploaded: number;
  failed_uploads: number;
  in_progress_uploads: number;
  success_rate: number | null;
  generated_at: string;
  data_source: 'cloudflare_d1' | 'local_memory';
  is_production: boolean;
  readiness: ExecutionReadiness;
  storage: StorageMetrics;
  automation: AutomationSettings;
  recent_activity: ActivityLog[];
}

export interface IntegrationStatus {
  meta: {
    connected: boolean;
    app_id: string;
    has_secret: boolean;
  };
  google_drive: {
    connected: boolean;
    email: string;
    target_folder: string;
    quota_used_gb: number;
    quota_total_gb: number;
    scope_missing?: boolean;
    status?: 'connected' | 'scope_missing' | 'disconnected';
  };
  youtube: {
    connected: boolean;
    channel_title: string;
    channel_id: string;
    default_visibility: PublishingVisibility;
  };
  n8n: {
    configured: boolean;
    webhook_url: string;
    last_ping: string | null;
  };
}

export type IntegrationName = keyof IntegrationStatus;
export type IntegrationData = Partial<IntegrationStatus[keyof IntegrationStatus]>;

/**
 * Monitoring Adapter Protocol
 */
export interface ProfileCheckResult {
  accessible: boolean;
  username: string;
  profile_url: string;
  status: ProfileMonitoringStatus;
  status_reason: string;
  status_code?: number;
  avatar_url?: string;
  display_name?: string;
  checked_at: string;
}

export interface DiscoveredReel {
  reel_id: string;
  permalink: string;
  caption: string;
  thumbnail_url: string;
  video_source_url?: string;
  published_at: string;
}

export interface ReelsDiscoveryResult {
  profile_id: string;
  new_reels: DiscoveredReel[];
  total_discovered: number;
  checked_at: string;
  notes?: string;
}

export interface IMonitoringAdapter {
  readonly name: string;
  checkProfile(profileUrl: string): Promise<ProfileCheckResult>;
  discoverReels(profile: MonitoredProfile, since?: string | null): Promise<ReelsDiscoveryResult>;
}

// =========================================================================
// Bulk Reel URL Submission and Sequential Processing Queue Types
// =========================================================================

export type BulkBatchStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'PAUSED'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type BulkQueueItemStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SKIPPED';

export interface BulkBatch {
  id: string;
  name: string | null;
  total_count: number;
  valid_count: number;
  invalid_count: number;
  pending_count: number;
  processing_count: number;
  completed_count: number;
  failed_count: number;
  skipped_count: number;
  status: BulkBatchStatus;
  is_paused: boolean;
  created_at: string;
  updated_at: string;
}

export interface BulkQueueItem {
  id: string;
  batch_id: string;
  position: number;
  original_url: string;
  shortcode: string;
  job_id: string | null;
  status: BulkQueueItemStatus;
  lease_token: string | null;
  lease_expires_at: number | null;
  attempts: number;
  max_attempts: number;
  error_details: string | null;
  result_summary: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
  // Hydrated associated UploadJob for UI display
  job?: UploadJob | null;
}

export interface BulkValidationItem {
  line: number;
  originalUrl: string;
  normalizedUrl: string;
  shortcode: string;
}

export interface BulkInvalidItem {
  line: number;
  rawText: string;
  reason: string;
}

export interface BulkDuplicateItem {
  line: number;
  rawText: string;
  shortcode: string;
  reason: string;
}

export interface BulkValidationResult {
  rawCount: number;
  validCount: number;
  invalidCount: number;
  duplicateCount: number;
  validItems: BulkValidationItem[];
  invalidItems: BulkInvalidItem[];
  duplicateItems: BulkDuplicateItem[];
}

export interface BulkSubmissionPayload {
  rawUrlsText: string;
  batchName?: string;
  confirmedRights?: boolean;
}

export interface BulkQueueProgressSummary {
  totalSubmitted: number;
  validUrls: number;
  invalidUrls: number;
  waiting: number;
  processing: number;
  completed: number;
  failed: number;
  skipped: number;
  isPaused: boolean;
}

export interface BulkQueueStatusResponse {
  success: boolean;
  activeBatch: BulkBatch | null;
  summary: BulkQueueProgressSummary;
  items: BulkQueueItem[];
  currentlyProcessingItem?: BulkQueueItem | null;
  error?: string;
}
/**
 * Phase 10: Provider Status Classification
 * Distinct classification for Instagram media resolution outcomes.
 */
export type MediaResolutionStatus =
  | 'MEDIA_AVAILABLE'
  | 'RESOLVED'
  | 'WAITING_FOR_AUTHORIZED_MEDIA'
  | 'AGE_RESTRICTED'
  | 'LOGIN_GATED'
  | 'RATE_LIMITED'
  | 'MEDIA_NOT_FOUND'
  | 'RESOLVER_UNAVAILABLE'
  | 'ACCESS_RESTRICTED'
  | 'NOT_FOUND'
  | 'INVALID_MEDIA'
  | 'UNSUPPORTED_FORMAT'
  | 'PROVIDER_UNAVAILABLE'
  | 'RIGHTS_UNCONFIRMED'
  | 'SOURCE_REQUIRED'
  | 'SOURCE_EXPIRED'
  | 'EXPORT_UNSUPPORTED'
  | 'SOURCE_VALIDATION_FAILED'
  | 'ERROR';

// Persistent Instagram Profile Backfill Engine Types
export * from './backfill';

// ============================================================================
// Sequential 5-Reel Automation Scheduler Types
// ============================================================================
export type AutomationBatchStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'WAITING_INTERVAL'
  | 'COMPLETED'
  | 'FAILED'
  | 'PAUSED';

export type AutomationBatchItemStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'SKIPPED';

export interface AutomationBatch {
  batch_id: string;
  profile_id: string;
  account_username: string;
  target_count: number;
  completed_count: number;
  current_reel_shortcode: string | null;
  batch_status: AutomationBatchStatus;
  next_execution_at: string | null;
  last_error: string | null;
  execution_lock_token: string | null;
  execution_lock_expires_at: number | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationBatchItem {
  id: string;
  batch_id: string;
  position: number;
  shortcode: string;
  original_url: string;
  caption?: string | null;
  published_at?: string | null;
  job_id: string | null;
  status: AutomationBatchItemStatus;
  youtube_video_id: string | null;
  drive_file_id: string | null;
  error_details: string | null;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationBatchProgressResponse {
  success: boolean;
  batch: AutomationBatch | null;
  items: AutomationBatchItem[];
  remainingWaitSeconds?: number;
  error?: string;
}

// ============================================================================
// Google Drive to YouTube Shorts FIFO Queue Types (Phase 2)
// ============================================================================

export type DriveQueueStatus =
  | 'PENDING'
  | 'PROCESSING'
  | 'PUBLISHED'
  | 'FAILED'
  | 'SKIPPED';

export interface DriveQueueItem {
  id: string;
  drive_file_id: string;
  drive_filename: string;
  drive_created_time: string;
  mime_type: string;
  size_bytes: number;
  md5_checksum?: string | null;
  position: number;
  queue_status: DriveQueueStatus;
  retry_count: number;
  max_retries: number;
  lease_token?: string | null;
  lease_expires_at?: number | null;
  error_details?: string | null;
  discovered_at: string;
  started_at?: string | null;
  completed_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface VideoAiMetadata {
  drive_file_id: string;
  title: string;
  caption: string;
  description: string;
  hashtags_json: string;
  tags_json?: string | null;
  ai_model: string;
  generation_status: 'PENDING' | 'COMPLETED' | 'FAILED';
  created_at: string;
  updated_at: string;
}

export interface DailyPublishingQuota {
  ist_date: string;
  successful_uploads_count: number;
  max_limit: number;
  updated_at: string;
}

export interface DriveUploadRecord {
  id: string;
  drive_file_id: string;
  youtube_video_id: string;
  youtube_video_url: string;
  privacy_status: 'private' | 'unlisted' | 'public';
  ist_date: string;
  slot_time_ist?: string | null;
  published_at: string;
  receipt_signature?: string | null;
}

