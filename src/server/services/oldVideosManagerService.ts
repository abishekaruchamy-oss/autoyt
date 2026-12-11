/**
 * oldVideosManagerService.ts
 * AutoShorts Old Videos Manager & Shared Publishing Queue Orchestrator
 *
 * Responsibilities:
 * 1. Independent control of historical video selection, archiving, and publishing.
 * 2. Strategy-aware dispatch (OLDEST_FIRST, NEWEST_FIRST, MIXED_RATIO).
 * 3. Date-range and daily quota enforcement for historical publishing.
 * 4. Bridges into the existing Gemini AI and YouTube Shorts upload pipeline.
 * 5. Provides comprehensive telemetry (discovered, archived, published, remaining backlog).
 */

import { randomUUID } from 'node:crypto';
import { Repository } from '../db/repository';
import { DriveShortsPipeline, PublishVideoResult } from '../pipeline/DriveShortsPipeline';
import { DriveShortsSchedulerService } from '../queue/DriveShortsSchedulerService';
import { getValidDriveAccessToken, getValidYouTubeAccessToken } from './googleAuthService';
import { GlobalDuplicatePreventionService } from './globalDuplicatePreventionService';
import { GlobalPublishingGateService } from './globalPublishingGateService';
import {
  OldVideosPublishingSettings,
  MasterReel,
  DriveQueueItem,
  OldVideosPublishingStrategy,
} from '@/types';

export interface OldVideosDashboardSummary {
  discoveredCount: number;
  archivePendingCount: number;
  archivedCount: number;
  readyToPublishCount: number;
  publishingCount: number;
  publishedCount: number;
  failedCount: number;
  blockedCount: number;
  remainingBacklogCount: number;
  settings: OldVideosPublishingSettings;
}

export class OldVideosManagerService {
  /**
   * Retrieves the current Old Videos Manager settings.
   */
  static async getSettings(): Promise<OldVideosPublishingSettings> {
    return Repository.getOldVideosPublishingSettings();
  }

  /**
   * Updates Old Videos Manager configuration.
   */
  static async updateSettings(
    updates: Partial<OldVideosPublishingSettings>
  ): Promise<boolean> {
    return Repository.updateOldVideosPublishingSettings(updates);
  }

  /**
   * Computes real-time status counts across the master Reel catalog.
   */
  static async getDashboardSummary(): Promise<OldVideosDashboardSummary> {
    const settings = await this.getSettings();
    const allReels = await Repository.listMasterReels({ limit: 10000 });

    let discoveredCount = allReels.length;
    let archivePendingCount = 0;
    let archivedCount = 0;
    let readyToPublishCount = 0;
    let publishingCount = 0;
    let publishedCount = 0;
    let failedCount = 0;
    let blockedCount = 0;
    let remainingBacklogCount = 0;

    for (const reel of allReels) {
      if (reel.acquisition_status === 'PENDING' || reel.acquisition_status === 'STREAMING') {
        archivePendingCount++;
      }
      if (reel.acquisition_status === 'ARCHIVED' || Boolean(reel.drive_file_id)) {
        archivedCount++;
      }
      if (reel.publishing_status === 'PUBLISHED') {
        publishedCount++;
      } else if (reel.publishing_status === 'PROCESSING') {
        publishingCount++;
      } else if (reel.publishing_status === 'FAILED') {
        failedCount++;
      } else if (reel.publishing_status === 'BLOCKED') {
        blockedCount++;
      } else if (reel.acquisition_status === 'ARCHIVED' && reel.publishing_status === 'PENDING') {
        readyToPublishCount++;
      }

      if (reel.discovery_workflow === 'HISTORICAL_BACKFILL' && reel.publishing_status !== 'PUBLISHED') {
        remainingBacklogCount++;
      }
    }

    return {
      discoveredCount,
      archivePendingCount,
      archivedCount,
      readyToPublishCount,
      publishingCount,
      publishedCount,
      failedCount,
      blockedCount,
      remainingBacklogCount,
      settings,
    };
  }

  /**
   * Selects the next eligible video for publication according to active strategy and filters.
   */
  static async selectNextPublishingCandidate(): Promise<MasterReel | null> {
    const settings = await this.getSettings();

    // Query archived reels waiting for publication
    const candidates = await Repository.listMasterReels({
      acquisitionStatus: 'ARCHIVED',
      publishingStatus: 'PENDING',
      limit: 500,
    });

    if (candidates.length === 0) return null;

    // Filter by historical publishing enabled & date range
    const eligible = candidates.filter((reel) => {
      // If historical publishing is paused, strictly only publish new arrival reels
      if (reel.discovery_workflow === 'HISTORICAL_BACKFILL' && !settings.is_historical_publishing_enabled) {
        return false;
      }

      // Check date range filters on original_published_at
      if (reel.original_published_at) {
        if (settings.date_range_start && reel.original_published_at < settings.date_range_start) {
          return false;
        }
        if (settings.date_range_end && reel.original_published_at > settings.date_range_end) {
          return false;
        }
      }

      return true;
    });

    if (eligible.length === 0) return null;

    // Apply sorting strategy
    if (settings.publishing_strategy === 'OLDEST_FIRST') {
      eligible.sort((a, b) =>
        (a.original_published_at || '').localeCompare(b.original_published_at || '')
      );
    } else if (settings.publishing_strategy === 'NEWEST_FIRST') {
      eligible.sort((a, b) =>
        (b.original_published_at || '').localeCompare(a.original_published_at || '')
      );
    } else if (settings.publishing_strategy === 'MIXED_RATIO') {
      // Pick alternating based on ratio
      const newArrival = eligible.find((r) => r.discovery_workflow === 'NEW_REEL_MONITOR');
      if (newArrival) return newArrival;
    }

    return eligible[0] || null;
  }

  /**
   * Publishes the next eligible video through the existing AI + YouTube pipeline.
   */
  static async publishNextVideo(options: {
    mock?: boolean;
    mockVideoId?: string;
    fetchFn?: typeof fetch;
    nowMs?: number;
  } = {}): Promise<{ success: boolean; shortcode?: string; youtubeVideoId?: string; error?: string }> {
    const nowMs = options.nowMs ?? Date.now();
    const isProductionEnv =
      process.env.ENVIRONMENT === 'production' ||
      process.env.AUTOSHORTS_PRODUCTION_MODE === 'true';
    if (isProductionEnv && options.mock) {
      return {
        success: false,
        error: '[PRODUCTION_GUARD] Mock publishing bypass is strictly forbidden in production.',
      };
    }

    const oldSettings = await this.getSettings();
    const gate = await GlobalPublishingGateService.evaluateAndReservePublishGate({
      nowMs,
      source: 'OLD_VIDEOS',
      maxDailyOverride: oldSettings.max_historical_per_day,
    });

    if (!gate.allowed) {
      return {
        success: false,
        error:
          gate.code === 'PAUSED'
            ? 'Publishing schedule is currently paused (is_enabled = 0). Old videos publishing blocked.'
            : gate.reason,
      };
    }

    const reservationId = gate.reservationId;
    let reservationSettled = false;

    const releaseIfUnsettled = async () => {
      if (reservationId && !reservationSettled) {
        reservationSettled = true;
        await GlobalPublishingGateService.releasePublishReservation(reservationId);
      }
    };

    try {
      const ctxTime = { istDate: gate.dateStr, istTime: gate.timeStr };

      const candidate = await this.selectNextPublishingCandidate();
      if (!candidate || !candidate.drive_file_id) {
        await releaseIfUnsettled();
        return { success: false, error: 'No eligible archived video ready for publication.' };
      }

      if (reservationId) {
        const { bound } = await GlobalPublishingGateService.bindPublishReservationReelKey(reservationId, {
          shortcode: candidate.shortcode,
          driveFileId: candidate.drive_file_id,
        });
        if (!bound) {
          reservationSettled = true;
          return {
            success: false,
            shortcode: candidate.shortcode,
            error: `Upload blocked by concurrent/ambiguous global slot reservation (${candidate.shortcode}).`,
          };
        }
      }

      // Pre-flight duplicate & reconciliation check against Global Upload Registry
      const dupCheck = await GlobalDuplicatePreventionService.checkGlobalDuplicate(candidate.shortcode);
      if (dupCheck.isDuplicate && dupCheck.status === 'DUPLICATE_ALREADY_PUBLISHED' && dupCheck.youtubeVideoId) {
        await releaseIfUnsettled();
        await Repository.updateMasterReelStatus(candidate.shortcode, {
          publishing_status: 'PUBLISHED',
          youtube_video_id: dupCheck.youtubeVideoId,
          youtube_video_url: dupCheck.youtubeVideoUrl,
          published_at: new Date().toISOString(),
        });
        return {
          success: true,
          shortcode: candidate.shortcode,
          youtubeVideoId: dupCheck.youtubeVideoId,
        };
      }

      if (dupCheck.isDuplicate && dupCheck.status === 'RECONCILIATION_REQUIRED') {
        await releaseIfUnsettled();
        await Repository.updateMasterReelStatus(candidate.shortcode, {
          publishing_status: 'BLOCKED',
          last_error: dupCheck.message,
        });
        return {
          success: false,
          shortcode: candidate.shortcode,
          error: dupCheck.message,
        };
      }

      const claim = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
        inputUrl: `https://www.instagram.com/reel/${candidate.shortcode}/`,
        source: 'HISTORICAL_BACKFILL',
        driveFileId: candidate.drive_file_id,
      });
      if (!claim.claimed) {
        await releaseIfUnsettled();
        return {
          success: false,
          shortcode: candidate.shortcode,
          youtubeVideoId: claim.youtubeVideoId || undefined,
          error: claim.error || `Upload blocked by duplicate/reconciliation lock (${claim.status}).`,
        };
      }

      // Mark as PROCESSING
      await Repository.updateMasterReelStatus(candidate.shortcode, {
        publishing_status: 'PROCESSING',
      });

      // Resolve Drive Queue Item for existing DriveShortsPipeline (required by video_ai_metadata & drive_upload_records FK constraints)
      const nowIso = new Date().toISOString();
      const preLeaseToken = `oldv-${randomUUID()}`;
      const queueItem: DriveQueueItem = {
        id: `pub_${candidate.shortcode}`,
        drive_file_id: candidate.drive_file_id,
        drive_filename: `${candidate.source_username}_${candidate.shortcode}.mp4`,
        drive_created_time: candidate.original_published_at || nowIso,
        mime_type: 'video/mp4',
        size_bytes: 0,
        position: 1,
        queue_status: 'PENDING',
        retry_count: candidate.retry_count || 0,
        max_retries: 3,
        discovered_at: candidate.created_at,
        created_at: candidate.created_at,
        updated_at: nowIso,
      };
      const queueInserted = await Repository.addDriveQueueItem({
        ...queueItem,
        queue_status: 'PROCESSING',
        lease_token: preLeaseToken,
        lease_expires_at: Date.now() + 300_000,
        started_at: nowIso,
      });

      try {
        // Dispatch to existing verified pipeline
        const publishResult = await DriveShortsPipeline.publishVideo(queueItem, {
          mock: options.mock,
          mockVideoId: options.mockVideoId,
          fetchFn: options.fetchFn,
          istDate: ctxTime.istDate,
          publishedAtIso: new Date(nowMs).toISOString(),
          reservationId,
          leaseToken: queueInserted ? preLeaseToken : undefined,
          shortcode: candidate.shortcode,
        });

        if (publishResult.success && publishResult.youtubeVideoId) {
          await GlobalPublishingGateService.confirmPublishReservation(reservationId, {
            youtubeVideoId: publishResult.youtubeVideoId,
            shortcode: candidate.shortcode,
            driveFileId: candidate.drive_file_id,
            confirmedAtMs: nowMs,
          });
          reservationSettled = true;

          await Repository.updateMasterReelStatus(candidate.shortcode, {
            publishing_status: 'PUBLISHED',
            youtube_video_id: publishResult.youtubeVideoId,
            youtube_video_url: publishResult.youtubeVideoUrl,
            published_at: new Date().toISOString(),
            last_error: null,
          });

          // Record in Global Master Upload Registry
          await GlobalDuplicatePreventionService.recordSuccessfulPublication({
            shortcode: candidate.shortcode,
            youtubeVideoId: publishResult.youtubeVideoId,
            youtubeVideoUrl: publishResult.youtubeVideoUrl || `https://youtube.com/shorts/${publishResult.youtubeVideoId}`,
            driveFileId: candidate.drive_file_id,
          });

          return {
            success: true,
            shortcode: candidate.shortcode,
            youtubeVideoId: publishResult.youtubeVideoId,
          };
        } else {
          if (publishResult.reconciliationRequired) {
            await GlobalPublishingGateService.markPublishReservationAmbiguous(reservationId, {
              reason: publishResult.error,
              shortcode: candidate.shortcode,
              driveFileId: candidate.drive_file_id,
              nowMs,
            });
            reservationSettled = true;
          } else {
            await releaseIfUnsettled();
          }

          await Repository.updateMasterReelStatus(candidate.shortcode, {
            publishing_status: publishResult.reconciliationRequired ? 'BLOCKED' : 'FAILED',
            last_error: publishResult.error || 'YouTube publishing failed',
            retry_count: (candidate.retry_count || 0) + 1,
          });

          if (!publishResult.reconciliationRequired) {
            await Repository.upsertUploadRegistry({
              shortcode: candidate.shortcode,
              reel_id: `reel_${candidate.shortcode}`,
              publishing_status: 'FAILED',
            });
          }

          return {
            success: false,
            shortcode: candidate.shortcode,
            error: publishResult.error,
          };
        }
      } catch (err: any) {
        await releaseIfUnsettled();
        await Repository.updateMasterReelStatus(candidate.shortcode, {
          publishing_status: 'FAILED',
          last_error: err.message,
          retry_count: (candidate.retry_count || 0) + 1,
        });

        await Repository.upsertUploadRegistry({
          shortcode: candidate.shortcode,
          reel_id: `reel_${candidate.shortcode}`,
          publishing_status: 'FAILED',
        });

        return {
          success: false,
          shortcode: candidate.shortcode,
          error: err.message,
        };
      }
    } finally {
      await releaseIfUnsettled();
    }
  }
}
