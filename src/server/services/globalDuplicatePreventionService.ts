/**
 * GlobalDuplicatePreventionService.ts
 * Master Unified Duplicate Prevention Architecture for AutoShorts.
 *
 * Core Mandates:
 * 1. Canonical Reel Identification: Normalizes all Instagram Reel URL permutations into a
 *    single canonical shortcode, stripping all tracking query params (?igsh, ?utm_*, etc.).
 * 2. Persistent D1 Upload Registry: Checks database-level unique constraints before any download,
 *    Drive upload, or YouTube upload.
 * 3. Atomic Concurrency Lock: Prevents race conditions when two workers receive the same Reel simultaneously.
 * 4. Cross-Source Protection: Unifies Apify monitoring, historical backfill, manual URL submissions,
 *    and scheduled publishing under one canonical registry.
 * 5. Ambiguous Upload Reconciliation: Never blindly repeats videos.insert after a timeout or error.
 */

import { Repository } from '../db/repository';
import { extractReelShortcode } from '../media/MediaResolver';
import {
  UploadRegistryRecord,
  UploadRegistryPublishingStatus,
  UploadRegistryAcquisitionSource,
} from '@/types';

export interface DuplicateCheckResult {
  isDuplicate: boolean;
  status:
    | 'NOT_DUPLICATE'
    | 'DUPLICATE_ALREADY_PUBLISHED'
    | 'EXISTING_JOB_IN_PROGRESS'
    | 'RECONCILIATION_REQUIRED'
    | 'BLOCKED';
  shortcode: string;
  canonicalUrl: string;
  youtubeVideoId?: string | null;
  youtubeVideoUrl?: string | null;
  driveFileId?: string | null;
  jobId?: string | null;
  message?: string;
  existingRecord?: UploadRegistryRecord | null;
}

export interface ReelClaimResult {
  success: boolean;
  claimed: boolean;
  status: UploadRegistryPublishingStatus;
  shortcode: string;
  canonicalUrl: string;
  record?: UploadRegistryRecord;
  error?: string;
  youtubeVideoId?: string | null;
  youtubeVideoUrl?: string | null;
}

export class GlobalDuplicatePreventionService {
  private static claimingLocks = new Set<string>();

  /**
   * Normalizes any Instagram Reel URL variant or raw shortcode into its canonical identity.
   * Strips tracking parameters, query strings, and trailing slashes.
   */
  static normalizeReel(input: string): {
    isValid: boolean;
    shortcode: string;
    canonicalUrl: string;
    error?: string;
  } {
    const extracted = extractReelShortcode(input);
    if (!extracted.isValid || !extracted.shortcode) {
      return {
        isValid: false,
        shortcode: '',
        canonicalUrl: '',
        error: extracted.error || 'Invalid Instagram Reel URL or shortcode.',
      };
    }

    return {
      isValid: true,
      shortcode: extracted.shortcode,
      canonicalUrl: extracted.canonicalUrl || `https://www.instagram.com/reel/${extracted.shortcode}/`,
    };
  }

  /**
   * Global Pre-Flight Duplicate Check.
   * Checks upload_registry, master_reels, and upload_jobs across all acquisition sources.
   * If already published or currently processing, returns early to prevent re-downloads or duplicate uploads.
   */
  static async checkGlobalDuplicate(
    input: string,
    options: { targetChannelId?: string } = {}
  ): Promise<DuplicateCheckResult> {
    const norm = this.normalizeReel(input);
    if (!norm.isValid) {
      return {
        isDuplicate: false,
        status: 'NOT_DUPLICATE',
        shortcode: '',
        canonicalUrl: '',
        message: norm.error,
      };
    }

    const { shortcode, canonicalUrl } = norm;

    // 1. Primary check: Master Upload Registry
    const regRecord = await Repository.getUploadRegistryByShortcode(shortcode);
    if (regRecord) {
      if (regRecord.publishing_status === 'PUBLISHED' && regRecord.youtube_video_id) {
        return {
          isDuplicate: true,
          status: 'DUPLICATE_ALREADY_PUBLISHED',
          shortcode,
          canonicalUrl,
          youtubeVideoId: regRecord.youtube_video_id,
          youtubeVideoUrl: regRecord.youtube_video_url,
          driveFileId: regRecord.drive_file_id,
          jobId: regRecord.job_id,
          message: `Reel #${shortcode} has already been published to YouTube (Video ID: ${regRecord.youtube_video_id}). Duplicate upload prevented.`,
          existingRecord: regRecord,
        };
      }

      if (regRecord.publishing_status === 'PROCESSING') {
        return {
          isDuplicate: true,
          status: 'EXISTING_JOB_IN_PROGRESS',
          shortcode,
          canonicalUrl,
          driveFileId: regRecord.drive_file_id,
          jobId: regRecord.job_id,
          message: `Reel #${shortcode} is currently being processed by job ${regRecord.job_id || 'active'}. Concurrent duplicate execution prevented.`,
          existingRecord: regRecord,
        };
      }

      if (regRecord.publishing_status === 'RECONCILIATION_REQUIRED') {
        return {
          isDuplicate: true,
          status: 'RECONCILIATION_REQUIRED',
          shortcode,
          canonicalUrl,
          driveFileId: regRecord.drive_file_id,
          jobId: regRecord.job_id,
          message: `Reel #${shortcode} was interrupted during upload and requires status reconciliation. Automated re-upload prevented.`,
          existingRecord: regRecord,
        };
      }
    }

    // 2. Secondary check: Master Reels table (Apify & Historical Backfill)
    const masterReel = await Repository.getMasterReelByShortcode(shortcode);
    if (masterReel) {
      if (masterReel.publishing_status === 'PUBLISHED' && masterReel.youtube_video_id) {
        // Sync to upload registry for future fast lookup
        await Repository.upsertUploadRegistry({
          shortcode,
          reel_id: `reel_${shortcode}`,
          youtube_video_id: masterReel.youtube_video_id,
          youtube_video_url: masterReel.youtube_video_url,
          drive_file_id: masterReel.drive_file_id,
          acquisition_source:
            masterReel.discovery_workflow === 'HISTORICAL_BACKFILL'
              ? 'HISTORICAL_BACKFILL'
              : 'APIFY_MONITOR',
          publishing_status: 'PUBLISHED',
          target_youtube_channel: options.targetChannelId || null,
        });

        return {
          isDuplicate: true,
          status: 'DUPLICATE_ALREADY_PUBLISHED',
          shortcode,
          canonicalUrl,
          youtubeVideoId: masterReel.youtube_video_id,
          youtubeVideoUrl: masterReel.youtube_video_url,
          driveFileId: masterReel.drive_file_id,
          message: `Reel #${shortcode} has already been published to YouTube (Video ID: ${masterReel.youtube_video_id}). Duplicate upload prevented.`,
        };
      }

      if (masterReel.publishing_status === 'PROCESSING') {
        return {
          isDuplicate: true,
          status: 'EXISTING_JOB_IN_PROGRESS',
          shortcode,
          canonicalUrl,
          driveFileId: masterReel.drive_file_id,
          message: `Reel #${shortcode} is currently being processed in the master pipeline. Concurrent execution prevented.`,
        };
      }
    }

    // 3. Tertiary check: Upload Jobs table (Manual Submissions)
    const uploadJob = await Repository.getUploadJobByShortcode(shortcode);
    if (uploadJob) {
      if (uploadJob.status === 'COMPLETED' && uploadJob.youtube_video_id) {
        await Repository.upsertUploadRegistry({
          shortcode,
          reel_id: uploadJob.reel_id || `reel_${shortcode}`,
          youtube_video_id: uploadJob.youtube_video_id,
          youtube_video_url: uploadJob.youtube_video_url,
          drive_file_id: uploadJob.drive_file_id,
          acquisition_source: 'MANUAL_SUBMISSION',
          publishing_status: 'PUBLISHED',
          job_id: uploadJob.id,
          target_youtube_channel: options.targetChannelId || null,
        });

        return {
          isDuplicate: true,
          status: 'DUPLICATE_ALREADY_PUBLISHED',
          shortcode,
          canonicalUrl,
          youtubeVideoId: uploadJob.youtube_video_id,
          youtubeVideoUrl: uploadJob.youtube_video_url,
          driveFileId: uploadJob.drive_file_id,
          jobId: uploadJob.id,
          message: `Reel #${shortcode} has already been published to YouTube (Video ID: ${uploadJob.youtube_video_id}). Duplicate upload prevented.`,
        };
      }

      if (
        uploadJob.status === 'RECEIVED' ||
        uploadJob.status === 'RESOLVING_MEDIA' ||
        uploadJob.status === 'VALIDATING_MEDIA' ||
        uploadJob.status === 'ARCHIVING_TO_DRIVE' ||
        uploadJob.status === 'VERIFYING_DRIVE_ARCHIVE' ||
        uploadJob.status === 'UPLOADING_TO_YOUTUBE' ||
        uploadJob.status === 'VERIFYING_YOUTUBE_PUBLICATION'
      ) {
        return {
          isDuplicate: true,
          status: 'EXISTING_JOB_IN_PROGRESS',
          shortcode,
          canonicalUrl,
          driveFileId: uploadJob.drive_file_id,
          jobId: uploadJob.id,
          message: `Reel #${shortcode} is actively processing (Job status: ${uploadJob.status}). Concurrent duplicate prevented.`,
        };
      }

      if (uploadJob.status === 'AMBIGUOUS_UPLOAD') {
        return {
          isDuplicate: true,
          status: 'RECONCILIATION_REQUIRED',
          shortcode,
          canonicalUrl,
          driveFileId: uploadJob.drive_file_id,
          jobId: uploadJob.id,
          message: `Reel #${shortcode} is in an ambiguous upload state and requires reconciliation before retry.`,
        };
      }
    }

    // 4. Quaternary check: Drive Upload Records (FIFO scheduler publications)
    if (masterReel?.drive_file_id) {
      const driveUploadRecords = await Repository.getDriveUploadRecords();
      const existingDriveUpload = driveUploadRecords.find(
        (r) => r.drive_file_id === masterReel.drive_file_id
      );
      if (existingDriveUpload) {
        await Repository.upsertUploadRegistry({
          shortcode,
          reel_id: `reel_${shortcode}`,
          drive_file_id: existingDriveUpload.drive_file_id,
          youtube_video_id: existingDriveUpload.youtube_video_id,
          youtube_video_url: existingDriveUpload.youtube_video_url,
          acquisition_source: 'APIFY_MONITOR',
          publishing_status: 'PUBLISHED',
        });

        return {
          isDuplicate: true,
          status: 'DUPLICATE_ALREADY_PUBLISHED',
          shortcode,
          canonicalUrl,
          youtubeVideoId: existingDriveUpload.youtube_video_id,
          youtubeVideoUrl: existingDriveUpload.youtube_video_url,
          driveFileId: existingDriveUpload.drive_file_id,
          message: `Reel #${shortcode} has already been published to YouTube via Drive queue (Video ID: ${existingDriveUpload.youtube_video_id}).`,
        };
      }
    }

    return {
      isDuplicate: false,
      status: 'NOT_DUPLICATE',
      shortcode,
      canonicalUrl,
    };
  }

  /**
   * Atomically claims or registers a Reel for processing with database-backed concurrency protection.
   * If another worker claims or publishes this Reel concurrently, immediately returns a duplicate signal.
   */
  static async claimOrRegisterReelAtomic(params: {
    inputUrl: string;
    source: UploadRegistryAcquisitionSource;
    jobId?: string;
    mediaId?: string;
    driveFileId?: string;
    targetChannel?: string;
  }): Promise<ReelClaimResult> {
    const norm = this.normalizeReel(params.inputUrl);
    if (!norm.isValid) {
      return {
        success: false,
        claimed: false,
        status: 'FAILED',
        shortcode: '',
        canonicalUrl: '',
        error: norm.error,
      };
    }

    const { shortcode, canonicalUrl } = norm;
    const reelId = `reel_${shortcode}`;

    if (this.claimingLocks.has(shortcode)) {
      return {
        success: false,
        claimed: false,
        status: 'EXISTING_JOB_IN_PROGRESS',
        shortcode,
        canonicalUrl,
        error: `Concurrent claim race detected: Reel #${shortcode} is actively being claimed by another worker.`,
      };
    }
    this.claimingLocks.add(shortcode);

    try {
      // Run global duplicate pre-flight
      const preflight = await this.checkGlobalDuplicate(shortcode, {
        targetChannelId: params.targetChannel,
      });

      if (preflight.isDuplicate) {
        return {
          success: false,
          claimed: false,
          status: preflight.status as UploadRegistryPublishingStatus,
          shortcode,
          canonicalUrl,
          youtubeVideoId: preflight.youtubeVideoId,
          youtubeVideoUrl: preflight.youtubeVideoUrl,
          error: preflight.message,
        };
      }

      // Atomically register/claim with D1 UNIQUE constraint
      try {
        const record = await Repository.upsertUploadRegistry({
          shortcode,
          reel_id: reelId,
          instagram_media_id: params.mediaId || null,
          drive_file_id: params.driveFileId || null,
          acquisition_source: params.source,
          publishing_status: 'PROCESSING',
          job_id: params.jobId || null,
          target_youtube_channel: params.targetChannel || null,
        });

        return {
          success: true,
          claimed: true,
          status: 'PROCESSING',
          shortcode,
          canonicalUrl,
          record,
        };
      } catch (err: any) {
        // Concurrency race: Another worker committed the record between pre-flight and claim
        const current = await Repository.getUploadRegistryByShortcode(shortcode);
        if (current?.publishing_status === 'PUBLISHED') {
          return {
            success: false,
            claimed: false,
            status: 'DUPLICATE_ALREADY_PUBLISHED',
            shortcode,
            canonicalUrl,
            youtubeVideoId: current.youtube_video_id,
            youtubeVideoUrl: current.youtube_video_url,
            error: `Concurrent race detected: Reel #${shortcode} was already published by another worker.`,
          };
        }

        return {
          success: false,
          claimed: false,
          status: 'EXISTING_JOB_IN_PROGRESS',
          shortcode,
          canonicalUrl,
          error: `Concurrent race detected: Reel #${shortcode} is currently being processed by another worker.`,
        };
      }
    } finally {
      this.claimingLocks.delete(shortcode);
    }
  }

  /**
   * Commits a successful YouTube publication to the global upload registry.
   */
  static async recordSuccessfulPublication(params: {
    shortcode: string;
    youtubeVideoId: string;
    youtubeVideoUrl: string;
    driveFileId?: string;
    channelId?: string;
    jobId?: string;
  }): Promise<UploadRegistryRecord> {
    const norm = this.normalizeReel(params.shortcode);
    const shortcode = norm.isValid ? norm.shortcode : params.shortcode;
    const nowIso = new Date().toISOString();

    const record = await Repository.upsertUploadRegistry({
      shortcode,
      reel_id: `reel_${shortcode}`,
      youtube_video_id: params.youtubeVideoId,
      youtube_video_url: params.youtubeVideoUrl,
      drive_file_id: params.driveFileId || null,
      target_youtube_channel: params.channelId || null,
      job_id: params.jobId || null,
      publishing_status: 'PUBLISHED',
      upload_timestamp: nowIso,
    });

    // Mirror to MasterReel if present
    const masterReel = await Repository.getMasterReelByShortcode(shortcode);
    if (masterReel) {
      await Repository.updateMasterReelStatus(shortcode, {
        publishing_status: 'PUBLISHED',
        youtube_video_id: params.youtubeVideoId,
        youtube_video_url: params.youtubeVideoUrl,
        published_at: nowIso,
      });
    }

    return record;
  }

  /**
   * Transitions an interrupted upload into RECONCILIATION_REQUIRED state.
   * Guarantees that videos.insert is never blindly repeated.
   */
  static async markReconciliationRequired(
    shortcode: string,
    reason: string,
    jobId?: string
  ): Promise<void> {
    const norm = this.normalizeReel(shortcode);
    const safeShortcode = norm.isValid ? norm.shortcode : shortcode;

    await Repository.upsertUploadRegistry({
      shortcode: safeShortcode,
      reel_id: `reel_${safeShortcode}`,
      publishing_status: 'RECONCILIATION_REQUIRED',
      job_id: jobId || null,
    });

    console.warn(
      `[GlobalDuplicatePrevention] Reel #${safeShortcode} marked RECONCILIATION_REQUIRED: ${reason}`
    );
  }
}
