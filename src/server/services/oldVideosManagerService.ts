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

import { Repository } from '../db/repository';
import { DriveShortsPipeline, PublishVideoResult } from '../pipeline/DriveShortsPipeline';
import { DriveShortsSchedulerService } from '../queue/DriveShortsSchedulerService';
import { getValidDriveAccessToken, getValidYouTubeAccessToken } from './googleAuthService';
import { GlobalDuplicatePreventionService } from './globalDuplicatePreventionService';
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
      if (reel.acquisition_status === 'ARCHIVED') {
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
    const schedule = await Repository.getPublishingScheduleSettings();

    // Hard server-side pause and quota enforcement across historical queue too
    if (!schedule.is_enabled) {
      return {
        success: false,
        error: 'Publishing schedule is currently paused (is_enabled = 0). Old videos publishing blocked.',
      };
    }

    const ctxTime = DriveShortsSchedulerService.getTimeContext(nowMs, schedule.timezone);
    const quota = await Repository.getDailyPublishingQuota(ctxTime.istDate);
    const publishedToday = quota?.successful_uploads_count || 0;
    if (publishedToday >= schedule.daily_target) {
      return {
        success: false,
        error: `Daily publishing limit reached (${publishedToday}/${schedule.daily_target}). Old videos publishing held until next day.`,
      };
    }

    const weeklyTarget = Math.max(1, schedule.weekly_target || schedule.daily_target * 7 || 14);
    const publishedWeek = await Repository.getWeeklyPublishingCount(ctxTime.istDate);
    if (publishedWeek >= weeklyTarget) {
      return {
        success: false,
        error: `Weekly publishing limit reached (${publishedWeek}/${weeklyTarget}). Old videos publishing held.`,
      };
    }

    const minIntervalHours = Number(schedule.min_interval_hours || 0);
    if (minIntervalHours > 0) {
      const lastIso = await Repository.getLastDriveUploadTimestamp();
      if (lastIso) {
        const lastMs = new Date(lastIso).getTime();
        const elapsedMs = nowMs - lastMs;
        const requiredMs = minIntervalHours * 3600000;
        if (!Number.isNaN(lastMs) && elapsedMs >= 0 && elapsedMs < requiredMs) {
          return {
            success: false,
            error: `Minimum publishing interval (${minIntervalHours}h) has not elapsed since last upload.`,
          };
        }
      }
    }

    const candidate = await this.selectNextPublishingCandidate();
    if (!candidate || !candidate.drive_file_id) {
      return { success: false, error: 'No eligible archived video ready for publication.' };
    }

    // Pre-flight duplicate & reconciliation check against Global Upload Registry
    const dupCheck = await GlobalDuplicatePreventionService.checkGlobalDuplicate(candidate.shortcode);
    if (dupCheck.isDuplicate && dupCheck.status === 'DUPLICATE_ALREADY_PUBLISHED' && dupCheck.youtubeVideoId) {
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

    // Resolve Drive Queue Item for existing DriveShortsPipeline
    const queueItem: DriveQueueItem = {
      id: `pub_${candidate.shortcode}`,
      drive_file_id: candidate.drive_file_id,
      drive_filename: `${candidate.source_username}_${candidate.shortcode}.mp4`,
      drive_created_time: candidate.original_published_at || new Date().toISOString(),
      mime_type: 'video/mp4',
      size_bytes: 0,
      position: 1,
      queue_status: 'PENDING',
      retry_count: candidate.retry_count || 0,
      max_retries: 3,
      discovered_at: candidate.created_at,
      created_at: candidate.created_at,
      updated_at: new Date().toISOString(),
    };

    try {
      // Dispatch to existing verified pipeline
      const publishResult = await DriveShortsPipeline.publishVideo(queueItem, {
        mock: options.mock,
        mockVideoId: options.mockVideoId,
        fetchFn: options.fetchFn,
        istDate: ctxTime.istDate,
        publishedAtIso: new Date(nowMs).toISOString(),
      });

      if (publishResult.success && publishResult.youtubeVideoId) {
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
      await Repository.updateMasterReelStatus(candidate.shortcode, {
        publishing_status: 'FAILED',
        last_error: err.message,
        retry_count: (candidate.retry_count || 0) + 1,
      });

      return {
        success: false,
        shortcode: candidate.shortcode,
        error: err.message,
      };
    }
  }
}
