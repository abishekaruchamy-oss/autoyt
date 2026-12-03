/**
 * DriveShortsPipeline.ts
 * AutoShorts Google Drive -> YouTube Shorts Cloud-Native Streaming Pipeline
 *
 * Core Architecture & Invariants:
 * 1. Zero Local Disk Footprint: Streams video bytes directly from Google Drive API v3
 *    to YouTube Data API v3 resumable upload via bounded RAM chunk buffers. No MP4 files on SSD.
 * 2. Automated AI Content Analysis: Evaluates actual video content with Gemini multimodal model
 *    to produce title, description, caption, and hashtags before upload.
 * 3. Cache-First Idempotency: AI metadata is persisted in D1 before upload; retries reuse cached metadata
 *    with 0 additional AI API calls.
 * 4. Staging Safety Invariant: Enforces privacyStatus: 'private' in staging (ENVIRONMENT === 'staging').
 * 5. Ambiguous Upload Reconciliation: Verifies existing resumable session URI status before restarting an upload.
 * 6. Quota and Receipt Tracking: Atomically records publication receipts and increments daily IST quota upon verified YouTube video ID.
 */

import { randomUUID } from 'node:crypto';
import {
  DriveQueueItem,
  DailyPublishingQuota,
  DriveUploadRecord,
  VideoAiMetadata,
} from '@/types';
import { Repository } from '../db/repository';
import { YouTubeService, YouTubeUploadResult } from '../services/youtubeService';
import {
  getValidDriveAccessToken,
  getValidYouTubeAccessToken,
} from '../services/googleAuthService';
import { TopicMetadataService } from '../metadata/TopicMetadataService';
import { DriveFifoQueueService } from '../queue/DriveFifoQueueService';
import { GlobalDuplicatePreventionService } from '../services/globalDuplicatePreventionService';
import { evaluatePerReelRights } from '../services/rightsPolicyService';
import { signUploadReceipt } from '../backfill/uploadProvenance';

export interface PublishVideoOptions {
  driveAccessToken?: string;
  youtubeAccessToken?: string;
  geminiApiKey?: string;
  istDate?: string;
  slotTimeIst?: string;
  publishedAtIso?: string;
  sessionUri?: string;
  onSessionInitiated?: (uri: string) => Promise<void>;
  mock?: boolean;
  mockVideoId?: string;
  fetchFn?: typeof fetch;
  enforcePrivate?: boolean;
  leaseToken?: string;
  reservationId?: string;
  shortcode?: string;
}

export interface PublishVideoResult {
  success: boolean;
  driveFileId: string;
  youtubeVideoId?: string;
  youtubeVideoUrl?: string;
  privacyStatus?: string;
  title?: string;
  caption?: string;
  description?: string;
  hashtags?: string[];
  quota?: DailyPublishingQuota;
  reconciliationRequired?: boolean;
  sessionUri?: string;
  error?: string;
  cachedMetadataUsed?: boolean;
}

export class DriveShortsPipeline {
  /**
   * Publishes a single queued Drive video to YouTube Shorts:
   * 1. Resolves valid Drive and YouTube access tokens.
   * 2. Resolves or generates AI multimodal metadata (persisting to D1 before upload).
   * 3. Streams video from Google Drive to YouTube Resumable Upload (in RAM, 0 disk bytes).
   * 4. Enforces privacyStatus: 'private' in staging.
   * 5. Atomically increments IST daily quota and records upload receipt upon verified YouTube video ID.
   * 6. Marks queue item PUBLISHED or holds ambiguous uploads in RECONCILIATION_REQUIRED.
   */
  static async publishVideo(
    queueItem: DriveQueueItem,
    options: PublishVideoOptions = {}
  ): Promise<PublishVideoResult> {
    const {
      mock = false,
      mockVideoId,
      fetchFn = fetch,
      enforcePrivate = false,
      istDate = new Date(Date.now() + 5.5 * 3600000).toISOString().slice(0, 10),
      slotTimeIst,
      publishedAtIso,
    } = options;

    const isProductionEnv =
      process.env.ENVIRONMENT === 'production' ||
      process.env.AUTOSHORTS_PRODUCTION_MODE === 'true';

    if (mock && isProductionEnv) {
      return {
        success: false,
        driveFileId: queueItem.drive_file_id,
        error: '[PRODUCTION_GUARD] Mock publishing bypass is strictly forbidden in production.',
      };
    }

    if (queueItem.error_details?.startsWith('RECONCILIATION_REQUIRED:')) {
      return {
        success: false,
        driveFileId: queueItem.drive_file_id,
        reconciliationRequired: true,
        error: `Upload blocked pending reconciliation (${queueItem.error_details})`,
      };
    }

    const derivedShortcode =
      options.shortcode ||
      GlobalDuplicatePreventionService.extractShortcodeFromDriveFilename(
        queueItem.drive_filename,
        queueItem.drive_file_id
      );

    // Scheduled publishing independently checks per-Reel rights when linked to an Instagram shortcode record
    if (!mock && derivedShortcode && !derivedShortcode.startsWith('drv_')) {
      const [masterReel, uploadJob] = await Promise.all([
        Repository.getMasterReelByShortcode(derivedShortcode),
        Repository.getUploadJobByShortcode(derivedShortcode),
      ]);
      const rightsRecord =
        masterReel?.rights_status === 'RIGHTS_REJECTED'
          ? masterReel
          : uploadJob || masterReel;
      if (rightsRecord) {
        const rightsEval = evaluatePerReelRights(rightsRecord);
        if (!rightsEval.allowed) {
          await DriveFifoQueueService.releaseVideoLease(
            queueItem.drive_file_id,
            options.leaseToken || queueItem.lease_token || '',
            false,
            rightsEval.reason
          ).catch(() => {});
          return {
            success: false,
            driveFileId: queueItem.drive_file_id,
            error: rightsEval.reason,
          };
        }
      }
    }
    const dupCheck = await GlobalDuplicatePreventionService.checkGlobalDuplicate(derivedShortcode);
    if (dupCheck.isDuplicate) {
      if (dupCheck.status === 'RECONCILIATION_REQUIRED') {
        return {
          success: false,
          driveFileId: queueItem.drive_file_id,
          reconciliationRequired: true,
          error: dupCheck.message,
        };
      }
      if (dupCheck.status === 'DUPLICATE_ALREADY_PUBLISHED' && dupCheck.youtubeVideoId) {
        return {
          success: false,
          driveFileId: queueItem.drive_file_id,
          youtubeVideoId: dupCheck.youtubeVideoId,
          youtubeVideoUrl: dupCheck.youtubeVideoUrl || undefined,
          error: dupCheck.message,
        };
      }
    }

    let leaseToken = options.leaseToken || queueItem.lease_token;
    if (!leaseToken) {
      const leaseRes = await DriveFifoQueueService.acquireVideoLease(queueItem.drive_file_id);
      if (!leaseRes.acquired || !leaseRes.leaseToken) {
        return {
          success: false,
          driveFileId: queueItem.drive_file_id,
          error: `Could not acquire lease for video ${queueItem.drive_file_id} - already locked or processing`,
        };
      }
      leaseToken = leaseRes.leaseToken;
    }

    try {
      // 1. Resolve Access Tokens
      let driveToken = options.driveAccessToken;
      let youtubeToken = options.youtubeAccessToken;

      if (!mock) {
        if (!driveToken) {
          driveToken = (await getValidDriveAccessToken()) || undefined;
        }
        if (!youtubeToken) {
          youtubeToken = (await getValidYouTubeAccessToken()) || undefined;
        }

        if (!driveToken) {
          throw new Error('Google Drive access token is not available or account is disconnected');
        }
        if (!youtubeToken) {
          throw new Error('YouTube access token is not available or account is disconnected');
        }

        const automation = await Repository.getAutomationSettings();
        const configuredFolderId =
          automation.drive_folder_id && automation.drive_folder_id !== 'root'
            ? automation.drive_folder_id
            : undefined;
        const driveCheck = await DriveFifoQueueService.validateDriveFileForExecution(
          queueItem,
          driveToken,
          { expectedFolderId: configuredFolderId }
        );
        if (!driveCheck.valid) {
          if (driveCheck.permanent) {
            await DriveFifoQueueService.skipQueueItemAndReleaseLease(
              queueItem.drive_file_id,
              driveCheck.reason,
              leaseToken
            );
          } else {
            await DriveFifoQueueService.releaseVideoLease(
              queueItem.drive_file_id,
              leaseToken,
              false,
              driveCheck.reason
            );
          }
          return {
            success: false,
            driveFileId: queueItem.drive_file_id,
            error: driveCheck.reason,
          };
        }
      } else {
        driveToken = driveToken || 'mock_drive_access_token';
        youtubeToken = youtubeToken || 'mock_youtube_access_token';
      }

      // 2. Resolve AI Video Content Metadata
      // Check cache first to avoid unnecessary AI API calls on retries
      const existingCached = await Repository.getVideoAiMetadata(queueItem.drive_file_id);
      const cachedMetadataUsed = Boolean(
        existingCached &&
          existingCached.generation_status === 'COMPLETED' &&
          existingCached.originality_status !== 'FAILED'
      );

      let metadata: {
        title: string;
        caption: string;
        description: string;
        hashtags: string[];
        tags: string[];
        categoryId?: string;
      };

      if (cachedMetadataUsed && existingCached) {
        let hashtags: string[] = ['#shorts'];
        let tags: string[] = ['shorts'];
        try {
          hashtags = JSON.parse(existingCached.hashtags_json);
          tags = existingCached.tags_json ? JSON.parse(existingCached.tags_json) : ['shorts'];
        } catch {
          // fallback defaults
        }
        metadata = {
          title: existingCached.title,
          caption: existingCached.caption,
          description: existingCached.description,
          hashtags,
          tags,
          categoryId: existingCached.youtube_category_id || undefined,
        };
      } else if (mock) {
        // Mock metadata generator for isolated tests
        const baseTitle = queueItem.drive_filename.replace(/\.[^/.]+$/, '').trim();
        const shortTitle = baseTitle.length > 55 ? `${baseTitle.slice(0, 52)}...` : baseTitle;
        metadata = {
          title: shortTitle || 'Autonomous Shorts Exploration',
          caption: `Discover the fascinating insights behind ${baseTitle || 'this clip'}.`,
          description: `Watch this full breakdown.\n\n#shorts #autoshorts #viral`,
          hashtags: ['#shorts', '#autoshorts', '#viral'],
          tags: ['shorts', 'autoshorts', 'viral'],
          categoryId: '24',
        };

        // Persist mock metadata to D1
        const mockAiRecord: VideoAiMetadata = {
          drive_file_id: queueItem.drive_file_id,
          title: metadata.title,
          caption: metadata.caption,
          description: metadata.description,
          hashtags_json: JSON.stringify(metadata.hashtags),
          tags_json: JSON.stringify(metadata.tags),
          ai_model: 'gemini-3.8-flash',
          generation_status: 'COMPLETED',
          originality_status: 'PASSED',
          youtube_category: 'Entertainment',
          youtube_category_id: '24',
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        };
        await Repository.saveVideoAiMetadata(mockAiRecord);
      } else {
        // Live Multimodal Video Analysis via Gemini
        const resolved = await TopicMetadataService.resolveDriveVideoMetadata({
          driveFileId: queueItem.drive_file_id,
          driveFileName: queueItem.drive_filename,
          driveAccessToken: driveToken,
          geminiApiKey: options.geminiApiKey || process.env.GEMINI_API_KEY,
          fetchFn,
        });

        metadata = {
          title: resolved.title,
          caption: resolved.summaryText,
          description: resolved.description,
          hashtags: resolved.hashtags,
          tags: resolved.tags || ['shorts'],
          categoryId: resolved.categoryId,
        };
      }

      // 3. Determine Privacy Status (Enforce 'private' in staging, otherwise honor default_visibility or fail-closed 'private')
      const automation = await Repository.getAutomationSettings();
      const configuredVisibility = automation.default_visibility || 'private';
      const isStaging =
        process.env.ENVIRONMENT === 'staging' ||
        process.env.PASSIVE_STAGING_MODE === 'true' ||
        enforcePrivate;

      const privacyStatus: 'private' | 'unlisted' | 'public' = isStaging
        ? 'private'
        : configuredVisibility;

      // 4. Cloud-Native Streaming to YouTube
      let uploadResult: YouTubeUploadResult;
      let activeSessionUri: string | undefined = options.sessionUri;

      if (mock) {
        const vid = mockVideoId || `mock-yt-${queueItem.drive_file_id}`;
        uploadResult = {
          videoId: vid,
          videoUrl: `https://youtube.com/shorts/${vid}`,
          title: metadata.title,
          privacyStatus,
          publishedAt: publishedAtIso || new Date().toISOString(),
        };
      } else {
        const sourceVideoUrl = `https://www.googleapis.com/drive/v3/files/${queueItem.drive_file_id}?alt=media`;
        const sourceHeaders = {
          Authorization: `Bearer ${driveToken}`,
        };

        uploadResult = await YouTubeService.streamVideoToYouTube(
          sourceVideoUrl,
          {
            title: metadata.title,
            caption: metadata.caption,
            description: metadata.description,
            tags: metadata.tags,
            categoryId: metadata.categoryId,
            requireValidatedMetadata: true,
            privacyStatus,
          },
          youtubeToken!,
          {
            sourceHeaders,
            sessionUri: options.sessionUri,
            onSessionInitiated: async (uri) => {
              activeSessionUri = uri;
              if (options.onSessionInitiated) {
                await options.onSessionInitiated(uri);
              }
            },
          }
        );
      }

      if (!uploadResult.videoId) {
        const missingIdErr: any = new Error('YouTube upload completed without returning a valid video ID');
        missingIdErr.sessionUri = activeSessionUri || uploadResult.sessionUri;
        throw missingIdErr;
      }

      // 5. Record Publication Receipt and Increment IST Quota
      const pubResult = await DriveFifoQueueService.recordPublicationSuccess({
        driveFileId: queueItem.drive_file_id,
        leaseToken,
        youtubeVideoId: uploadResult.videoId,
        youtubeVideoUrl: uploadResult.videoUrl,
        privacyStatus,
        istDate,
        slotTimeIst,
        publishedAtIso,
        shortcode: derivedShortcode,
        reservationId: options.reservationId,
      });

      return {
        success: true,
        driveFileId: queueItem.drive_file_id,
        youtubeVideoId: uploadResult.videoId,
        youtubeVideoUrl: uploadResult.videoUrl,
        privacyStatus,
        title: metadata.title,
        caption: metadata.caption,
        description: metadata.description,
        hashtags: metadata.hashtags,
        quota: pubResult.quota,
        sessionUri: uploadResult.sessionUri || activeSessionUri,
        cachedMetadataUsed,
      };
    } catch (err: any) {
      const errMsg = err?.message || 'Unknown publishing error';
      const interruptedSessionUri: string | undefined = err?.sessionUri;
      console.error(`[DriveShortsPipeline] Publishing failed for ${queueItem.drive_file_id}:`, errMsg);

      if (interruptedSessionUri) {
        const holdReason = `RECONCILIATION_REQUIRED: Interrupted/ambiguous YouTube upload (${errMsg})`;
        await GlobalDuplicatePreventionService.markReconciliationRequired(
          derivedShortcode,
          holdReason,
          undefined,
          queueItem.drive_file_id
        );
        await DriveFifoQueueService.releaseVideoLease(
          queueItem.drive_file_id,
          leaseToken,
          false,
          holdReason
        );

        return {
          success: false,
          driveFileId: queueItem.drive_file_id,
          reconciliationRequired: true,
          sessionUri: interruptedSessionUri,
          error: holdReason,
        };
      }

      // Non-ambiguous failure: Release lease and record normal failure
      await DriveFifoQueueService.releaseVideoLease(
        queueItem.drive_file_id,
        leaseToken,
        false,
        errMsg
      );

      return {
        success: false,
        driveFileId: queueItem.drive_file_id,
        error: errMsg,
      };
    }
  }
}
