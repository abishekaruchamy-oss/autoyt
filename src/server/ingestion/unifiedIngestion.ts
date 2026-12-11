/**
 * unifiedIngestion.ts
 * Canonical multi-source ingestion normalization, cross-source duplicate verification,
 * and dashboard telemetry aggregation across:
 *   1. Google Drive FIFO Queue (`DRIVE_FIFO`)
 *   2. Direct Instagram Reel URL Submission (`DIRECT_REEL_URL`)
 *   3. Public Instagram Profile Monitoring (`PROFILE_MONITOR`)
 *
 * Uses existing Cloudflare D1 tables exclusively (`drive_video_queue`, `drive_uploads`,
 * `upload_jobs`, `master_reels`, `upload_registry`, `operator_rights_declarations`,
 * `monitored_profiles`, `instagram_sources`, `apify_accounts`, `apify_usage_records`).
 */

import {
  ActivityLog,
  DriveQueueItem,
  DriveUploadRecord,
  MasterReel,
  OperatorRightsDeclaration,
  SourceAuthorization,
  UnifiedAcquisitionStage,
  UnifiedIngestionDuplicateEvent,
  UnifiedIngestionJob,
  UnifiedIngestionOverview,
  UnifiedIngestionSourceType,
  UnifiedProcessingStatus,
  UploadJob,
} from '@/types';
import { Repository } from '../db/repository';
import { GlobalDuplicatePreventionService } from '../services/globalDuplicatePreventionService';
import { MAX_APIFY_MONTHLY_BUDGET_USD } from '../services/apifyService';
import { evaluatePerReelRights, evaluateSourceAuthorizationMatch } from '../services/rightsPolicyService';

export interface SubmissionStageSummary {
  urlAccepted: boolean;
  rightsVerified: boolean;
  metadataExtracted: boolean;
  mediaRetrieved: boolean;
  videoArchived: boolean;
  metadataValidated: boolean;
  readyForPublishing: boolean;
  published: boolean;
  currentStage: UnifiedAcquisitionStage;
  requiresManualAction: boolean;
  honestMessage: string;
}

/**
 * Generates a deterministic canonical fingerprint for deduplication across all ingestion sources.
 */
export function buildDuplicateFingerprint(params: {
  shortcode?: string | null;
  driveFileId?: string | null;
  md5Checksum?: string | null;
  reelId?: string | null;
}): string {
  const cleanShortcode = params.shortcode?.trim();
  if (cleanShortcode && !cleanShortcode.startsWith('drv_')) {
    return `ig_reel:${cleanShortcode}`;
  }
  if (params.driveFileId?.trim()) {
    return params.md5Checksum?.trim()
      ? `drive_md5:${params.md5Checksum.trim()}:file:${params.driveFileId.trim()}`
      : `drive_file:${params.driveFileId.trim()}`;
  }
  if (params.reelId?.trim()) {
    return `reel_id:${params.reelId.trim()}`;
  }
  return 'unknown:unindexed';
}

function mapUploadJobStage(job: UploadJob): {
  stage: UnifiedAcquisitionStage;
  processingStatus: UnifiedProcessingStatus;
  acquisitionStatus: string;
} {
  const hasDrive = Boolean(job.drive_file_id);
  const hasYt = Boolean(job.youtube_video_id);
  const errLower = (job.error_details || '').toLowerCase();

  if (job.status === 'COMPLETED' && hasYt) {
    return { stage: 'PUBLISHED', processingStatus: 'PUBLISHED', acquisitionStatus: 'MEDIA_ARCHIVED_AND_PUBLISHED' };
  }
  if (job.status === 'AMBIGUOUS_UPLOAD' || errLower.includes('reconciliation_required')) {
    return { stage: 'AMBIGUOUS', processingStatus: 'AMBIGUOUS', acquisitionStatus: 'RECONCILIATION_REQUIRED' };
  }
  if (job.status === 'WAITING_FOR_AUTHORIZED_MEDIA') {
    return {
      stage: 'BLOCKED_OR_WAITING',
      processingStatus: 'WAITING_MEDIA',
      acquisitionStatus: 'METADATA_ONLY_MEDIA_GATED',
    };
  }
  if (job.status === 'WAITING_FOR_AUTHORIZATION') {
    return {
      stage: 'BLOCKED_OR_WAITING',
      processingStatus: 'WAITING_MEDIA',
      acquisitionStatus: 'WAITING_FOR_AUTHORIZATION',
    };
  }
  if (job.status === 'FAILED' || job.status === 'PERMANENTLY_FAILED') {
    return {
      stage: 'FAILED',
      processingStatus: errLower.includes('duplicate') ? 'DUPLICATE_BLOCKED' : 'FAILED',
      acquisitionStatus: hasDrive ? 'MEDIA_ARCHIVED_UPLOAD_FAILED' : 'ACQUISITION_FAILED',
    };
  }
  if (job.status === 'FAILED_RETRYING' || job.status === 'RETRYING') {
    return {
      stage: 'READY_FOR_PUBLISHING',
      processingStatus: 'QUEUED',
      acquisitionStatus: 'AUTOMATIC_RETRY_SCHEDULED',
    };
  }
  if (
    job.status === 'STORED_IN_DRIVE' ||
    job.status === 'STORED_DRIVE' ||
    job.status === 'DRIVE_ARCHIVED' ||
    job.status === 'METADATA_VALIDATED' ||
    job.status === 'QUEUED_FOR_UPLOAD'
  ) {
    return {
      stage: 'READY_FOR_PUBLISHING',
      processingStatus: 'ARCHIVED_DRIVE',
      acquisitionStatus: 'ARCHIVED_READY_FOR_YOUTUBE',
    };
  }
  if (
    job.status === 'PREPARING_YOUTUBE_METADATA' ||
    job.status === 'UPLOADING' ||
    job.status === 'UPLOADING_TO_YOUTUBE' ||
    job.status === 'YOUTUBE_PROCESSING' ||
    job.status === 'VERIFYING_YOUTUBE_PUBLICATION' ||
    job.status === 'VERIFYING_UPLOAD'
  ) {
    return {
      stage: 'READY_FOR_PUBLISHING',
      processingStatus: 'PUBLISHING',
      acquisitionStatus: 'UPLOADING_TO_YOUTUBE',
    };
  }
  if (job.status === 'ARCHIVING_TO_DRIVE' || job.status === 'VERIFYING_DRIVE_ARCHIVE' || job.status === 'DOWNLOADING') {
    return {
      stage: 'VIDEO_ARCHIVED',
      processingStatus: 'RESOLVING',
      acquisitionStatus: 'STREAMING_TO_DRIVE',
    };
  }
  if (job.status === 'MEDIA_AVAILABLE' || job.status === 'MEDIA_RETRIEVED') {
    return {
      stage: hasDrive ? 'READY_FOR_PUBLISHING' : 'MEDIA_RETRIEVED',
      processingStatus: hasDrive ? 'ARCHIVED_DRIVE' : 'QUEUED',
      acquisitionStatus: hasDrive ? 'ARCHIVED_HELD_BY_SCHEDULE' : 'MEDIA_STREAM_VALIDATED',
    };
  }
  if (job.status === 'RESOLVING_CREATOR' || job.status === 'RESOLVING_MEDIA' || job.status === 'VALIDATING_MEDIA' || job.status === 'DETECTED') {
    return {
      stage: 'METADATA_EXTRACTED',
      processingStatus: 'RESOLVING',
      acquisitionStatus: 'RESOLVING_MEDIA_STREAM',
    };
  }
  return {
    stage: 'URL_ACCEPTED',
    processingStatus: 'PENDING',
    acquisitionStatus: job.status || 'RECEIVED',
  };
}

/**
 * Produces an explicit 5-stage progress breakdown for Direct Reel URL submissions.
 * Never claims media retrieval or archive completion when upstream blocks raw video extraction.
 */
export function buildSubmissionStageSummary(job: UploadJob): SubmissionStageSummary {
  const mapped = mapUploadJobStage(job);
  const urlAccepted = true;
  const isWaiting =
    job.status === 'WAITING_FOR_AUTHORIZED_MEDIA' ||
    job.status === 'WAITING_FOR_AUTHORIZATION';
  const isFailedBeforeMedia =
    (job.status === 'FAILED' || job.status === 'PERMANENTLY_FAILED') &&
    !job.drive_file_id &&
    !['MEDIA_AVAILABLE', 'MEDIA_RETRIEVED', 'VALIDATING_MEDIA', 'ARCHIVING_TO_DRIVE'].includes(String(job.status));

  const metadataExtracted =
    Boolean(job.caption && !job.caption.startsWith('Reel #')) ||
    Boolean(job.resolved_provider) ||
    !['RECEIVED', 'SUBMITTED', 'VALIDATING_URL'].includes(job.status);

  const mediaRetrieved =
    Boolean(job.drive_file_id) ||
    [
      'MEDIA_AVAILABLE',
      'MEDIA_RETRIEVED',
      'ARCHIVING_TO_DRIVE',
      'VERIFYING_DRIVE_ARCHIVE',
      'STORED_IN_DRIVE',
      'STORED_DRIVE',
      'DRIVE_ARCHIVED',
      'PREPARING_YOUTUBE_METADATA',
      'METADATA_VALIDATED',
      'QUEUED_FOR_UPLOAD',
      'UPLOADING',
      'UPLOADING_TO_YOUTUBE',
      'YOUTUBE_PROCESSING',
      'VERIFYING_YOUTUBE_PUBLICATION',
      'COMPLETED',
    ].includes(job.status);

  const videoArchived =
    Boolean(job.drive_file_id) ||
    [
      'STORED_IN_DRIVE',
      'STORED_DRIVE',
      'DRIVE_ARCHIVED',
      'PREPARING_YOUTUBE_METADATA',
      'METADATA_VALIDATED',
      'QUEUED_FOR_UPLOAD',
      'UPLOADING',
      'UPLOADING_TO_YOUTUBE',
      'YOUTUBE_PROCESSING',
      'VERIFYING_YOUTUBE_PUBLICATION',
      'COMPLETED',
    ].includes(job.status);

  const readyForPublishing =
    Boolean(job.youtube_video_id) ||
    (videoArchived &&
      (job.status === 'MEDIA_AVAILABLE' ||
        job.status === 'STORED_IN_DRIVE' ||
        job.status === 'STORED_DRIVE' ||
        job.status === 'DRIVE_ARCHIVED' ||
        job.status === 'PREPARING_YOUTUBE_METADATA' ||
        job.status === 'METADATA_VALIDATED' ||
        job.status === 'QUEUED_FOR_UPLOAD' ||
        job.status === 'UPLOADING' ||
        job.status === 'UPLOADING_TO_YOUTUBE' ||
        job.status === 'YOUTUBE_PROCESSING'));

  const published = job.status === 'COMPLETED' && Boolean(job.youtube_video_id);
  const rightsVerified = evaluatePerReelRights(job).allowed;
  const metadataValidated =
    job.ai_generation_status === 'COMPLETED' && job.ai_originality_status === 'PASSED';

  let honestMessage = job.error_details || `Pipeline stage: ${mapped.stage}`;
  if (published) {
    honestMessage = `Archived in Google Drive and published as YouTube Short (${job.youtube_video_id}).`;
  } else if (isWaiting) {
    honestMessage =
      job.error_details ||
      'Reel URL accepted and metadata checked, but raw video binary is gated by Instagram. Try Automatic (Apify fallback) or supply a creator-authorized direct MP4 URL or Drive File ID in Advanced Settings.';
  } else if (videoArchived && !published) {
    honestMessage =
      job.error_details ||
      'Video archived safely in Google Drive and ready for publishing (held until active publishing window).';
  } else if (mediaRetrieved && !videoArchived) {
    honestMessage =
      job.error_details ||
      'Authorized media stream validated and ready for Google Drive archival.';
  } else if (isFailedBeforeMedia) {
    honestMessage = job.error_details || 'Media acquisition failed before video could be retrieved.';
  }

  return {
    urlAccepted,
    rightsVerified,
    metadataExtracted,
    mediaRetrieved,
    videoArchived,
    metadataValidated,
    readyForPublishing,
    published,
    currentStage: mapped.stage,
    requiresManualAction: isWaiting || job.status === 'FAILED',
    honestMessage,
  };
}

export function normalizeDriveQueueItem(
  item: DriveQueueItem,
  options: {
    folderId: string;
    receipt?: DriveUploadRecord | null;
    rightsActive: boolean;
  }
): UnifiedIngestionJob {
  const derivedCode = GlobalDuplicatePreventionService.extractShortcodeFromDriveFilename(
    item.drive_filename,
    item.drive_file_id
  );
  const cleanShortcode = derivedCode.startsWith('drv_') ? null : derivedCode;

  let stage: UnifiedAcquisitionStage = 'READY_FOR_PUBLISHING';
  let processingStatus: UnifiedProcessingStatus = 'QUEUED';
  let acquisitionStatus = 'ARCHIVED_IN_DRIVE_FIFO';

  if (item.queue_status === 'PUBLISHED') {
    stage = 'PUBLISHED';
    processingStatus = 'PUBLISHED';
    acquisitionStatus = 'PUBLISHED_FROM_DRIVE_FIFO';
  } else if (item.queue_status === 'PROCESSING') {
    stage = 'READY_FOR_PUBLISHING';
    processingStatus = 'PUBLISHING';
    acquisitionStatus = 'LEASED_FOR_YOUTUBE_UPLOAD';
  } else if (item.queue_status === 'FAILED') {
    const isAmbiguous = Boolean(item.error_details?.startsWith('RECONCILIATION_REQUIRED:'));
    stage = isAmbiguous ? 'AMBIGUOUS' : 'FAILED';
    processingStatus = isAmbiguous ? 'AMBIGUOUS' : 'FAILED';
    acquisitionStatus = isAmbiguous ? 'RECONCILIATION_REQUIRED' : 'DRIVE_FIFO_FAILED';
  } else if (item.queue_status === 'SKIPPED') {
    stage = 'SKIPPED';
    processingStatus = 'SKIPPED';
    acquisitionStatus = 'DRIVE_FILE_SKIPPED_OR_REMOVED';
  }

  return {
    id: item.id,
    sourceType: 'DRIVE_FIFO',
    sourceIdentifier: options.folderId || 'google_drive_backup_folder',
    contentIdentifier: cleanShortcode || item.drive_file_id,
    submittedAt: item.discovered_at || item.created_at,
    updatedAt: item.updated_at,
    acquisitionStatus,
    stage,
    rightsConfirmed: options.rightsActive,
    rightsProvenance: options.rightsActive
      ? 'Standing operator declaration active for Drive FIFO source'
      : 'Standing declaration not active',
    duplicateFingerprint: buildDuplicateFingerprint({
      shortcode: cleanShortcode,
      driveFileId: item.drive_file_id,
      md5Checksum: item.md5_checksum,
    }),
    processingStatus,
    resolvedProvider: 'GOOGLE_DRIVE_SOURCE',
    failureReason: item.error_details || null,
    retryCount: item.retry_count || 0,
    maxRetries: item.max_retries || 3,
    driveFileId: item.drive_file_id,
    driveFileUrl: `https://drive.google.com/file/d/${item.drive_file_id}/view`,
    youtubeVideoId: options.receipt?.youtube_video_id || null,
    youtubeVideoUrl: options.receipt?.youtube_video_url || null,
    canonicalUrl: cleanShortcode ? `https://www.instagram.com/reel/${cleanShortcode}/` : null,
    titleOrCaption: item.drive_filename,
  };
}

export function normalizeUploadJob(
  job: UploadJob,
  options: {
    profileUsernames: Set<string>;
    rightsDeclaration: OperatorRightsDeclaration | null;
    sourceAuthorizations?: SourceAuthorization[];
  }
): UnifiedIngestionJob {
  const mapped = mapUploadJobStage(job);
  const shortcode = job.shortcode || job.reel_id.replace(/^reel_/, '');
  const isProfileSource =
    job.media_source_type === 'SYNC_POLLING' ||
    (job.account_username !== 'creator' &&
      options.profileUsernames.has(job.account_username.toLowerCase()) &&
      !job.resolved_provider);
  const sourceType: UnifiedIngestionSourceType = isProfileSource
    ? 'PROFILE_MONITOR'
    : 'DIRECT_REEL_URL';
  const rightsEval = evaluatePerReelRights(job);
  const rightsConfirmed = rightsEval.allowed;
  const sourceAuthMatch =
    !rightsConfirmed &&
    options.sourceAuthorizations &&
    options.sourceAuthorizations.length > 0 &&
    job.rights_status !== 'RIGHTS_REJECTED'
      ? evaluateSourceAuthorizationMatch({
          handle: job.account_username,
          authorizations: options.sourceAuthorizations,
        })
      : { authorized: false };
  const sourceAuthorized = Boolean(rightsConfirmed || sourceAuthMatch.authorized);
  const aiVerified =
    job.ai_generation_status === 'COMPLETED' && job.ai_originality_status === 'PASSED';
  const isQueuedAwaitingTurn =
    (job.status === 'RECEIVED' || job.status === 'VALIDATING_URL' || job.status === 'CHECKING_RIGHTS_POLICY') &&
    sourceAuthorized;
  const publishingBlockers: string[] = [];
  if (!isQueuedAwaitingTurn) {
    if (!job.drive_file_id) publishingBlockers.push('Drive archive missing');
    if (!rightsConfirmed && !sourceAuthorized) publishingBlockers.push(rightsEval.code);
    if (!aiVerified && job.drive_file_id) publishingBlockers.push(`AI originality ${job.ai_originality_status || 'PENDING'}`);
  }
  if (job.youtube_video_id) publishingBlockers.push('Already published');

  let stageMeta: {
    fallback_triggered?: boolean;
    primary_failure_status?: string | null;
    apify_run_id?: string | null;
    fallback_cost_usd?: number | null;
    retry_after_seconds?: number | null;
  } = {};
  if (job.stage_retries_json) {
    try {
      stageMeta = JSON.parse(job.stage_retries_json);
    } catch {}
  }
  const retryAfterSeconds =
    typeof stageMeta.retry_after_seconds === 'number' && stageMeta.retry_after_seconds > 0
      ? stageMeta.retry_after_seconds
      : null;
  const baseUpdatedMs = Date.parse(job.updated_at || job.created_at || '');
  const nextRetryAt =
    retryAfterSeconds && Number.isFinite(baseUpdatedMs)
      ? new Date(baseUpdatedMs + retryAfterSeconds * 1000).toISOString()
      : null;

  return {
    id: job.id,
    sourceType,
    sourceIdentifier:
      sourceType === 'PROFILE_MONITOR'
        ? `@${job.account_username}`
        : job.original_reel_url || `https://www.instagram.com/reel/${shortcode}/`,
    contentIdentifier: shortcode,
    submittedAt: job.detected_at || job.created_at,
    updatedAt: job.updated_at,
    acquisitionStatus: mapped.acquisitionStatus,
    stage: mapped.stage,
    rightsConfirmed,
    sourceAuthorized,
    rightsProvenance:
      rightsEval.code === 'RIGHTS_CONFIRMED'
        ? job.rights_evidence || 'Explicit per-Reel rights confirmed'
        : sourceAuthorized
        ? 'Source Authorized (Auto-confirmed on run)'
        : rightsEval.code === 'RIGHTS_REJECTED'
        ? 'Per-Reel rights rejected'
        : 'Pending explicit per-Reel rights review',
    duplicateFingerprint: buildDuplicateFingerprint({
      shortcode,
      driveFileId: job.drive_file_id,
      reelId: job.reel_id,
    }),
    processingStatus: mapped.processingStatus,
    resolvedProvider: job.resolved_provider || job.media_source_type || null,
    failureReason: job.error_details || null,
    retryCount: job.retry_count || 0,
    maxRetries: job.max_retries || 3,
    driveFileId: job.drive_file_id,
    driveFileUrl: job.drive_file_url,
    youtubeVideoId: job.youtube_video_id,
    youtubeVideoUrl: job.youtube_video_url,
    canonicalUrl: job.original_reel_url,
    titleOrCaption: job.ai_youtube_title || job.caption,
    originalCaption: job.original_caption ?? job.caption ?? null,
    aiYoutubeTitle: job.ai_youtube_title ?? null,
    aiYoutubeDescription: job.ai_youtube_description ?? null,
    aiHashtags: (() => {
      try {
        return job.ai_hashtags_json ? JSON.parse(job.ai_hashtags_json) : [];
      } catch {
        return [];
      }
    })(),
    aiKeywords: (() => {
      try {
        return job.ai_keywords_json ? JSON.parse(job.ai_keywords_json) : [];
      } catch {
        return [];
      }
    })(),
    aiYoutubeCategory: job.ai_youtube_category ?? null,
    aiModel: job.ai_model ?? null,
    aiGeneratedAt: job.ai_generated_at ?? null,
    aiGenerationStatus: job.ai_generation_status ?? null,
    aiOriginalityStatus: job.ai_originality_status ?? null,
    aiOriginalityReason: job.ai_originality_reason ?? null,
    publishingMode: job.publishing_mode ?? null,
    rightsConfirmedExplicit: rightsConfirmed,
    rightsStatus: rightsEval.effectiveStatus,
    rightsDecidedAt: job.rights_decided_at ?? null,
    rightsOperatorIdentity: job.rights_operator_identity ?? null,
    rightsEvidence: job.rights_evidence ?? null,
    publishingEligible: Boolean(job.drive_file_id && !job.youtube_video_id && rightsConfirmed && aiVerified),
    publishingBlockers,
    retryAfterSeconds,
    nextRetryAt,
    fallbackTriggered: Boolean(job.resolved_provider === 'APIFY_FALLBACK' || stageMeta.fallback_triggered),
    primaryFailureStatus: stageMeta.primary_failure_status ?? null,
    apifyRunId: stageMeta.apify_run_id ?? null,
    fallbackCostUsd: stageMeta.fallback_cost_usd ?? null,
  };
}

export function normalizeMasterReel(
  reel: MasterReel,
  options: {
    rightsDeclaration: OperatorRightsDeclaration | null;
    sourceAuthorizations?: SourceAuthorization[];
  }
): UnifiedIngestionJob {
  const masterRightsEval = evaluatePerReelRights(reel);
  const masterRightsConfirmed = masterRightsEval.allowed;
  const sourceAuthMatch =
    !masterRightsConfirmed &&
    options.sourceAuthorizations &&
    options.sourceAuthorizations.length > 0 &&
    reel.rights_status !== 'RIGHTS_REJECTED'
      ? evaluateSourceAuthorizationMatch({
          handle: reel.source_username,
          sourceId: reel.source_id,
          authorizations: options.sourceAuthorizations,
        })
      : { authorized: false };
  const sourceAuthorized = Boolean(masterRightsConfirmed || sourceAuthMatch.authorized);
  const isUnqueuedPendingBacklog =
    sourceAuthorized &&
    reel.publishing_status === 'PENDING' &&
    !reel.youtube_video_id &&
    (reel.acquisition_status === 'PENDING' || reel.acquisition_status === 'URL_EXPIRED');

  let stage: UnifiedAcquisitionStage = 'METADATA_EXTRACTED';
  let processingStatus: UnifiedProcessingStatus = 'PENDING';
  let acquisitionStatusLabel = `${reel.discovery_workflow}:${reel.acquisition_status}`;

  if (reel.publishing_status === 'PUBLISHED' && reel.youtube_video_id) {
    stage = 'PUBLISHED';
    processingStatus = 'PUBLISHED';
  } else if (reel.publishing_status === 'BLOCKED') {
    stage = 'BLOCKED_OR_WAITING';
    processingStatus = 'DUPLICATE_BLOCKED';
  } else if (reel.acquisition_status === 'ARCHIVED') {
    stage = 'READY_FOR_PUBLISHING';
    processingStatus =
      reel.publishing_status === 'PROCESSING' ? 'PUBLISHING' : 'ARCHIVED_DRIVE';
  } else if (reel.acquisition_status === 'STREAMING') {
    stage = 'MEDIA_RETRIEVED';
    processingStatus = 'RESOLVING';
  } else if (isUnqueuedPendingBacklog) {
    stage = 'URL_ACCEPTED';
    processingStatus = 'PENDING';
    acquisitionStatusLabel =
      reel.acquisition_status === 'URL_EXPIRED'
        ? 'CATALOG_BACKLOG_URL_REFRESH'
        : 'CATALOG_BACKLOG_QUEUED';
  } else if (reel.acquisition_status === 'URL_EXPIRED') {
    stage = 'BLOCKED_OR_WAITING';
    processingStatus = 'WAITING_MEDIA';
  } else if (reel.acquisition_status === 'SKIPPED') {
    stage = 'SKIPPED';
    processingStatus = 'SKIPPED';
  } else if (reel.acquisition_status === 'FAILED' || reel.publishing_status === 'FAILED') {
    stage = 'FAILED';
    processingStatus = 'FAILED';
  }

  const masterAiVerified =
    reel.ai_generation_status === 'COMPLETED' && reel.ai_originality_status === 'PASSED';
  const masterBlockers: string[] = [];
  if (!isUnqueuedPendingBacklog && !(reel.publishing_status === 'PUBLISHED' && reel.youtube_video_id)) {
    if (!reel.drive_file_id) masterBlockers.push('Drive archive missing');
    if (!masterRightsConfirmed && !sourceAuthorized) masterBlockers.push(masterRightsEval.code);
    if (!masterAiVerified) masterBlockers.push(`AI originality ${reel.ai_originality_status || 'PENDING'}`);
  }

  return {
    id: reel.id,
    sourceType: 'PROFILE_MONITOR',
    sourceIdentifier: `@${reel.source_username}`,
    contentIdentifier: reel.shortcode,
    submittedAt: reel.created_at,
    updatedAt: reel.updated_at,
    acquisitionStatus: acquisitionStatusLabel,
    stage,
    rightsConfirmed: masterRightsConfirmed,
    sourceAuthorized,
    isCatalogBacklog: isUnqueuedPendingBacklog,
    rightsProvenance:
      masterRightsEval.code === 'RIGHTS_CONFIRMED'
        ? reel.rights_evidence || 'Explicit per-Reel rights confirmed'
        : sourceAuthorized
        ? 'Source Authorized (Auto-confirmed when queued)'
        : masterRightsEval.code === 'RIGHTS_REJECTED'
        ? 'Per-Reel rights rejected'
        : 'Pending explicit per-Reel rights review',
    duplicateFingerprint: buildDuplicateFingerprint({
      shortcode: reel.shortcode,
      driveFileId: reel.drive_file_id,
    }),
    processingStatus,
    resolvedProvider: reel.discovery_workflow,
    failureReason: reel.last_error || null,
    retryCount: reel.retry_count || 0,
    maxRetries: reel.max_retries || 3,
    driveFileId: reel.drive_file_id || null,
    driveFileUrl: reel.drive_file_url || null,
    youtubeVideoId: reel.youtube_video_id || null,
    youtubeVideoUrl: reel.youtube_video_url || null,
    canonicalUrl: reel.canonical_url,
    titleOrCaption: reel.ai_youtube_title || reel.caption || `Reel #${reel.shortcode}`,
    aiYoutubeTitle: reel.ai_youtube_title ?? null,
    aiGenerationStatus: reel.ai_generation_status ?? null,
    aiOriginalityStatus: reel.ai_originality_status ?? null,
    publishingMode: reel.publishing_mode ?? null,
    rightsConfirmedExplicit: masterRightsConfirmed,
    rightsStatus: masterRightsEval.effectiveStatus,
    rightsDecidedAt: reel.rights_decided_at ?? null,
    rightsOperatorIdentity: reel.rights_operator_identity ?? null,
    rightsEvidence: reel.rights_evidence ?? null,
    publishingEligible: Boolean(
      reel.drive_file_id && !reel.youtube_video_id && masterRightsConfirmed && masterAiVerified
    ),
    publishingBlockers: masterBlockers,
  };
}

export class UnifiedIngestionService {
  /**
   * Cross-source duplicate check across upload_registry, upload_jobs, master_reels, and drive_video_queue.
   */
  static async checkCrossSourceDuplicate(input: {
    reelUrlOrShortcode?: string | null;
    driveFileId?: string | null;
    md5Checksum?: string | null;
  }): Promise<{
    isDuplicate: boolean;
    sourceMatch?: UnifiedIngestionSourceType | 'UPLOAD_REGISTRY';
    fingerprint: string;
    reason?: string;
    existingYoutubeVideoId?: string | null;
  }> {
    if (input.reelUrlOrShortcode) {
      const regDup = await GlobalDuplicatePreventionService.checkGlobalDuplicate(input.reelUrlOrShortcode);
      if (regDup.isDuplicate) {
        return {
          isDuplicate: true,
          sourceMatch: 'UPLOAD_REGISTRY',
          fingerprint: buildDuplicateFingerprint({
            shortcode: regDup.shortcode,
            driveFileId: regDup.driveFileId || input.driveFileId,
            md5Checksum: input.md5Checksum,
          }),
          reason: regDup.message || `Duplicate detected (${regDup.status})`,
          existingYoutubeVideoId: regDup.youtubeVideoId || null,
        };
      }

      const norm = GlobalDuplicatePreventionService.normalizeReel(input.reelUrlOrShortcode);
      if (norm.isValid && norm.shortcode) {
        const masterReel = await Repository.getMasterReelByShortcode(norm.shortcode);
        if (masterReel && masterReel.acquisition_status !== 'SKIPPED' && masterReel.publishing_status !== 'FAILED') {
          return {
            isDuplicate: true,
            sourceMatch: 'PROFILE_MONITOR',
            fingerprint: buildDuplicateFingerprint({
              shortcode: norm.shortcode,
              driveFileId: masterReel.drive_file_id,
            }),
            reason: `Reel #${norm.shortcode} is already tracked by profile monitor (@${masterReel.source_username}, acquisition=${masterReel.acquisition_status}, publishing=${masterReel.publishing_status}).`,
            existingYoutubeVideoId: masterReel.youtube_video_id || null,
          };
        }

        const existingJob = await Repository.getUploadJobByShortcode(norm.shortcode);
        if (existingJob && existingJob.status !== 'FAILED') {
          return {
            isDuplicate: true,
            sourceMatch: 'DIRECT_REEL_URL',
            fingerprint: buildDuplicateFingerprint({
              shortcode: norm.shortcode,
              driveFileId: existingJob.drive_file_id,
              reelId: existingJob.reel_id,
            }),
            reason: `Reel #${norm.shortcode} already exists in direct submission queue (status=${existingJob.status}).`,
            existingYoutubeVideoId: existingJob.youtube_video_id || null,
          };
        }
      }
    }

    if (input.driveFileId || input.md5Checksum || input.reelUrlOrShortcode) {
      const targetCode = input.reelUrlOrShortcode
        ? GlobalDuplicatePreventionService.normalizeReel(input.reelUrlOrShortcode).shortcode
        : null;
      const queue = await Repository.getDriveQueueItems();
      const matchedItem = queue.find((item) => {
        if (item.queue_status === 'SKIPPED') return false;
        if (input.driveFileId && item.drive_file_id === input.driveFileId) return true;
        if (input.md5Checksum && item.md5_checksum && item.md5_checksum === input.md5Checksum) return true;
        if (targetCode) {
          const itemCode = GlobalDuplicatePreventionService.extractShortcodeFromDriveFilename(
            item.drive_filename,
            item.drive_file_id
          );
          return !itemCode.startsWith('drv_') && itemCode === targetCode;
        }
        return false;
      });
      if (matchedItem) {
        const derivedCode = GlobalDuplicatePreventionService.extractShortcodeFromDriveFilename(
          matchedItem.drive_filename,
          matchedItem.drive_file_id
        );
        return {
          isDuplicate: true,
          sourceMatch: 'DRIVE_FIFO',
          fingerprint: buildDuplicateFingerprint({
            shortcode: derivedCode.startsWith('drv_') ? null : derivedCode,
            driveFileId: matchedItem.drive_file_id,
            md5Checksum: matchedItem.md5_checksum,
          }),
          reason: `Already tracked in Google Drive FIFO queue (status=${matchedItem.queue_status}, file=${matchedItem.drive_file_id}).`,
        };
      }
    }

    return {
      isDuplicate: false,
      fingerprint: buildDuplicateFingerprint({
        shortcode: input.reelUrlOrShortcode || null,
        driveFileId: input.driveFileId || null,
        md5Checksum: input.md5Checksum || null,
      }),
    };
  }

  /**
   * Aggregates normalized operational overview across all three ingestion sources
   * using existing Cloudflare D1 tables without exposing secrets or raw tokens.
   */
  static async getOverview(): Promise<UnifiedIngestionOverview> {
    const [
      driveQueue,
      driveReceipts,
      uploadJobs,
      masterReels,
      profiles,
      sources,
      apifyAccounts,
      budgetSummary,
      rightsDecl,
      automation,
      readiness,
      activities,
      registryRecords,
      publishingSchedule,
      sourceAuthorizations,
    ] = await Promise.all([
      Repository.getDriveQueueItems(),
      Repository.getDriveUploadRecords(),
      Repository.getUploadJobs(),
      Repository.listMasterReels({ limit: 150 }),
      Repository.getMonitoredProfiles(),
      Repository.listInstagramSources(),
      Repository.listApifyAccounts(),
      Repository.getApifyMonthlyBudgetSummary(),
      Repository.getRightsDeclaration(),
      Repository.getAutomationSettings(),
      Repository.evaluateExecutionReadiness(),
      Repository.getActivityLogs(40),
      Repository.getUploadRegistryBridgeRecords(),
      Repository.getPublishingScheduleSettings(),
      Repository.listSourceAuthorizations(),
    ]);

    const rightsActive = rightsDecl?.status === 'ACTIVE';
    const profileUsernames = new Set(
      [...profiles.map((p) => p.username), ...sources.map((s) => s.username)]
        .filter(Boolean)
        .map((u) => u.toLowerCase())
    );
    const receiptByDriveId = new Map<string, DriveUploadRecord>();
    for (const rcpt of driveReceipts) {
      receiptByDriveId.set(rcpt.drive_file_id, rcpt);
    }

    const driveNormalized = driveQueue.map((item) =>
      normalizeDriveQueueItem(item, {
        folderId: automation.drive_folder_id || 'default',
        receipt: receiptByDriveId.get(item.drive_file_id) || null,
        rightsActive,
      })
    );
    const uploadNormalized = uploadJobs.map((job) =>
      normalizeUploadJob(job, {
        profileUsernames,
        rightsDeclaration: rightsDecl,
        sourceAuthorizations,
      })
    );
    const seenFingerprints = new Set<string>([
      ...driveNormalized.map((j) => j.duplicateFingerprint),
      ...uploadNormalized.map((j) => j.duplicateFingerprint),
    ]);
    const masterNormalized = masterReels
      .map((reel) =>
        normalizeMasterReel(reel, {
          rightsDeclaration: rightsDecl,
          sourceAuthorizations,
        })
      )
      .filter((j) => !seenFingerprints.has(j.duplicateFingerprint));

    const allJobs = [...driveNormalized, ...uploadNormalized, ...masterNormalized].sort(
      (a, b) => new Date(b.updatedAt || b.submittedAt).getTime() - new Date(a.updatedAt || a.submittedAt).getTime()
    );

    // Deduplicate stageJobs by shared driveFileId & youtubeVideoId so Processing Stages never inflates published count
    const uploadDriveFileIds = new Set(
      uploadNormalized.map((j) => j.driveFileId).filter((id): id is string => Boolean(id))
    );
    const seenStageYtIds = new Set<string>();
    const stageJobs = [...uploadNormalized, ...masterNormalized, ...driveNormalized].filter((j) => {
      if (j.sourceType === 'DRIVE_FIFO' && j.driveFileId && uploadDriveFileIds.has(j.driveFileId)) {
        return false;
      }
      if (j.stage === 'PUBLISHED') {
        if (!j.youtubeVideoId) return false;
        if (seenStageYtIds.has(j.youtubeVideoId)) return false;
        seenStageYtIds.add(j.youtubeVideoId);
      }
      return true;
    });

    const directUrlJobs = uploadNormalized.filter((j) => j.sourceType === 'DIRECT_REEL_URL');
    const lastDriveSync = driveQueue.reduce<string | null>((latest, item) => {
      if (!item.discovered_at) return latest;
      return !latest || item.discovered_at > latest ? item.discovered_at : latest;
    }, null);

    // Duplicate events from registry blocks, blocked master reels, and activity logs
    const recentEvents: UnifiedIngestionDuplicateEvent[] = [];
    for (const r of masterReels) {
      if (r.publishing_status === 'BLOCKED') {
        recentEvents.push({
          fingerprint: `ig_reel:${r.shortcode}`,
          contentIdentifier: r.shortcode,
          sourceType: 'PROFILE_MONITOR',
          reason: r.last_error || 'Blocked by global cross-source duplicate prevention.',
          timestamp: r.updated_at,
        });
      }
    }
    for (const act of activities as ActivityLog[]) {
      if (
        act.message.toLowerCase().includes('duplicate') ||
        act.message.toLowerCase().includes('already published')
      ) {
        const match = act.message.match(/#([A-Za-z0-9_-]{6,25})/);
        const cid = match ? match[1] : act.id;
        recentEvents.push({
          fingerprint: `ig_reel:${cid}`,
          contentIdentifier: cid,
          sourceType: 'DIRECT_REEL_URL',
          reason: act.message,
          timestamp: act.created_at,
        });
      }
    }
    const blockedRegistryCount = registryRecords.filter(
      (r) => r.publishing_status === 'BLOCKED' || r.publishing_status === 'DUPLICATE_ALREADY_PUBLISHED'
    ).length;

    const dedupedEvents = recentEvents.slice(0, 10);
    const duplicatesTotal = Math.max(blockedRegistryCount, dedupedEvents.length);

    const activeApifyAccounts = apifyAccounts.filter((a) => a.is_active);
    const hardLimit = MAX_APIFY_MONTHLY_BUDGET_USD;
    const spent = budgetSummary.monthlySpentUsd;
    const remaining = budgetSummary.monthlyRemainingUsd;

    return {
      generatedAt: new Date().toISOString(),
      sources: {
        driveFifo: {
          enabled: Boolean(automation.is_enabled || driveQueue.length > 0),
          connected: readiness.google_drive_connected,
          folderId: automation.drive_folder_id,
          folderName: automation.drive_folder_name,
          total: driveQueue.length,
          pending: driveQueue.filter((i) => i.queue_status === 'PENDING').length,
          processing: driveQueue.filter((i) => i.queue_status === 'PROCESSING').length,
          published: driveQueue.filter((i) => i.queue_status === 'PUBLISHED').length,
          failed: driveQueue.filter((i) => i.queue_status === 'FAILED').length,
          skipped: driveQueue.filter((i) => i.queue_status === 'SKIPPED').length,
          lastSyncedAt: lastDriveSync,
        },
        directUrl: {
          total: directUrlJobs.length,
          acceptedOrResolving: directUrlJobs.filter((j) =>
            ['URL_ACCEPTED', 'METADATA_EXTRACTED', 'MEDIA_RETRIEVED'].includes(j.stage)
          ).length,
          archivedInDrive: directUrlJobs.filter((j) =>
            ['VIDEO_ARCHIVED', 'READY_FOR_PUBLISHING'].includes(j.stage)
          ).length,
          readyForPublishing: directUrlJobs.filter((j) => j.stage === 'READY_FOR_PUBLISHING').length,
          waitingMedia: directUrlJobs.filter((j) => j.stage === 'BLOCKED_OR_WAITING').length,
          published: directUrlJobs.filter((j) => j.stage === 'PUBLISHED').length,
          failed: directUrlJobs.filter((j) => j.stage === 'FAILED').length,
          ambiguous: directUrlJobs.filter((j) => j.stage === 'AMBIGUOUS').length,
        },
        profileMonitoring: {
          totalProfiles: profiles.length,
          activeProfiles: profiles.filter((p) => p.status === 'ACTIVE').length,
          pausedProfiles: profiles.filter((p) => p.status === 'PAUSED').length,
          restrictedOrErrorProfiles: profiles.filter((p) =>
            ['RESTRICTED', 'NOT_FOUND', 'ERROR'].includes(p.status)
          ).length,
          configuredSources: sources.length,
          enabledSources: sources.filter((s) => s.is_monitoring_enabled).length,
          pausedSources: sources.filter((s) => !s.is_monitoring_enabled).length,
          totalReelsDiscovered: (() => {
            const linkedSourceIds = new Set(sources.map((s) => s.id));
            const sourceUsernames = new Set(sources.map((s) => s.username.toLowerCase()));
            const sourceTotal = sources.reduce((sum, s) => sum + (s.total_reels_discovered || 0), 0);
            const unlinkedProfilesTotal = profiles
              .filter(
                (p) =>
                  (!p.linked_instagram_source_id || !linkedSourceIds.has(p.linked_instagram_source_id)) &&
                  !sourceUsernames.has(p.username.toLowerCase())
              )
              .reduce((sum, p) => sum + (p.reels_detected_count || 0), 0);
            return sourceTotal + unlinkedProfilesTotal;
          })(),
          apifyConnected: activeApifyAccounts.length > 0,
          profiles: profiles.map((p) => ({
            id: p.id,
            username: p.username,
            status: p.status,
            accountPrivacy: p.account_privacy || 'UNKNOWN',
            providerAccessStatus:
              p.provider_access_status ||
              (p.status === 'ACTIVE' ? 'ACCESSIBLE' : p.status === 'ERROR' ? 'TRANSIENT_ERROR' : 'LOGIN_GATED'),
            privacySource: p.privacy_source ?? null,
            currentProvider: p.current_provider ?? null,
            lastProviderError: p.last_provider_error ?? (p.status !== 'ACTIVE' && p.status !== 'PAUSED' ? p.status_reason : null),
            lastAttemptedCheckAt: p.last_attempted_check_at ?? p.last_checked_at ?? null,
            lastSuccessfulCheckAt: p.last_successful_check_at ?? null,
            nextRetryAt: p.next_retry_at ?? null,
            consecutiveFailures: p.consecutive_failures ?? 0,
            linkedInstagramSourceId: p.linked_instagram_source_id ?? null,
            reelsDetectedCount: p.reels_detected_count || 0,
          })),
        },
      },
      stages: {
        urlAccepted: stageJobs.filter((j) => j.stage === 'URL_ACCEPTED').length,
        metadataExtracted: stageJobs.filter((j) => j.stage === 'METADATA_EXTRACTED').length,
        mediaRetrieved: stageJobs.filter((j) => j.stage === 'MEDIA_RETRIEVED').length,
        videoArchived: stageJobs.filter((j) => j.stage === 'VIDEO_ARCHIVED').length,
        readyForPublishing: stageJobs.filter((j) => j.stage === 'READY_FOR_PUBLISHING').length,
        published: stageJobs.filter((j) => j.stage === 'PUBLISHED' && Boolean(j.youtubeVideoId)).length,
        waitingMedia: stageJobs.filter((j) => j.stage === 'BLOCKED_OR_WAITING').length,
        duplicateBlocked: duplicatesTotal,
        failed: stageJobs.filter((j) => j.stage === 'FAILED').length,
        retrying: stageJobs.filter(
          (j) => j.retryCount > 0 && !['PUBLISHED', 'SKIPPED', 'FAILED'].includes(j.stage)
        ).length,
        skipped: stageJobs.filter((j) => j.stage === 'SKIPPED').length,
        ambiguous: stageJobs.filter((j) => j.stage === 'AMBIGUOUS').length,
      },
      duplicates: {
        totalDetected: duplicatesTotal,
        recentEvents: dedupedEvents,
      },
      failuresAndRetries: {
        failedCount: stageJobs.filter((j) => j.stage === 'FAILED').length,
        retryingCount: stageJobs.filter(
          (j) => j.retryCount > 0 && !['PUBLISHED', 'SKIPPED', 'FAILED'].includes(j.stage)
        ).length,
        awaitingMediaCount: stageJobs.filter((j) => j.stage === 'BLOCKED_OR_WAITING').length,
        ambiguousCount: stageJobs.filter((j) => j.stage === 'AMBIGUOUS').length,
      },
      rights: (() => {
        const unconfirmedJobs = allJobs.filter((j) => !j.rightsConfirmed);
        const sourceAuthorizedBacklogCount = masterNormalized.filter(
          (j) => Boolean(j.isCatalogBacklog && j.sourceAuthorized)
        ).length;
        const waitingAuthCount = uploadNormalized.filter(
          (j) =>
            !j.rightsConfirmed &&
            !['PUBLISHED', 'FAILED', 'SKIPPED'].includes(j.stage) &&
            !j.sourceAuthorized
        ).length;
        const legacyUnconfirmedCount = uploadNormalized.filter(
          (j) => !j.rightsConfirmed && ['PUBLISHED', 'FAILED', 'SKIPPED'].includes(j.stage)
        ).length;
        return {
          standingActive: rightsActive,
          policyVersion: rightsDecl?.policy_version || null,
          declaredAt: rightsDecl?.declared_at || null,
          confirmedJobsCount: allJobs.filter((j) => j.rightsConfirmed).length,
          unconfirmedJobsCount: unconfirmedJobs.length,
          pendingReviewCount: allJobs.filter(
            (j) => (j.rightsStatus || 'PENDING_RIGHTS_REVIEW') === 'PENDING_RIGHTS_REVIEW'
          ).length,
          rejectedRightsCount: allJobs.filter((j) => j.rightsStatus === 'RIGHTS_REJECTED').length,
          legacyUnconfirmedJobsCount: legacyUnconfirmedCount,
          waitingAuthorizationJobsCount: waitingAuthCount,
          sourceAuthorizedBacklogCount,
        };
      })(),
      apifyBudget: {
        hardMonthlyCeilingUsd: hardLimit,
        monthlySpentUsd: spent,
        monthlyRemainingUsd: remaining,
        percentageUsed: Math.min(100, Math.round((spent / hardLimit) * 1000) / 10),
        budgetExhausted: remaining <= 0,
        activeAccountsCount: activeApifyAccounts.length,
        totalUsageRecordsThisMonth: budgetSummary.totalUsageRecordsThisMonth,
      },
      publishingSchedule: {
        isEnabled: Boolean(publishingSchedule.is_enabled),
        dailyTarget: publishingSchedule.daily_target,
        slots: publishingSchedule.slots,
        timezone: publishingSchedule.timezone,
      },
      manualPublishing: {
        isEnabled: Boolean(automation.manual_publish_enabled),
        updatedAt: automation.manual_publish_updated_at ?? null,
      },
      jobs: allJobs.slice(0, 40),
    };
  }
}
