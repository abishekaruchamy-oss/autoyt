import { randomUUID } from 'node:crypto';
import {
  DriveQueueItem,
  DriveQueueStatus,
  DailyPublishingQuota,
  DriveUploadRecord,
} from '@/types';
import { GoogleDriveService, DriveFileMetadata } from '../services/googleDriveService';
import { Repository } from '../db/repository';
import { GlobalPublishingGateService } from '../services/globalPublishingGateService';
import { GlobalDuplicatePreventionService } from '../services/globalDuplicatePreventionService';

export interface DriveFolderSyncResult {
  success: boolean;
  folderId: string;
  totalDiscovered: number;
  newlyAdded: number;
  alreadyTracked: number;
  queueTotal: number;
  totalPagesScanned: number;
  items: DriveQueueItem[];
}

export interface DriveQueueStats {
  total: number;
  pending: number;
  processing: number;
  published: number;
  failed: number;
  skipped: number;
}

export class DriveFifoQueueService {
  /**
   * Synchronizes an authorized Google Drive folder to the durable FIFO queue in D1.
   *
   * Features:
   * 1. Multi-page pagination traversal using Google Drive API v3.
   * 2. Strict FIFO ordering: oldest createdTime first, deterministic file ID tie-breaker.
   * 3. Zero-duplication guarantee: already-discovered file IDs are never re-queued or reset.
   * 4. Position durability: preserves existing queue positions and appends newly found files deterministically.
   */
  static async syncDriveFolderToQueue(
    folderId: string,
    accessToken: string,
    options: {
      pageSize?: number;
      maxPages?: number;
      fetchFn?: typeof fetch;
    } = {}
  ): Promise<DriveFolderSyncResult> {
    if (!folderId || !accessToken) {
      throw new Error('DriveFifoQueueService.syncDriveFolderToQueue requires folderId and accessToken');
    }

    // 1. Discover all eligible video files from Drive in strict FIFO order
    const discovery = await GoogleDriveService.discoverEligibleFifoVideos(
      folderId,
      accessToken,
      options
    );

    // 2. Fetch existing queue items from database
    const existingQueue = await Repository.getDriveQueueItems();
    const existingFileIds = new Set(existingQueue.map((item) => item.drive_file_id));

    // 3. Find the maximum existing position
    let maxPosition = 0;
    for (const item of existingQueue) {
      if (item.position > maxPosition) {
        maxPosition = item.position;
      }
    }

    // 4. Filter for new videos only
    const newFiles = discovery.files.filter((f) => !existingFileIds.has(f.id));
    const nowIso = new Date().toISOString();
    const newlyAddedItems: DriveQueueItem[] = [];

    // 5. Insert new items sequentially with strict incrementing positions
    for (const file of newFiles) {
      maxPosition += 1;
      const item: DriveQueueItem = {
        id: `dq-${randomUUID()}`,
        drive_file_id: file.id,
        drive_filename: file.name,
        drive_created_time: file.createdTime || nowIso,
        mime_type: file.mimeType || 'video/mp4',
        size_bytes: file.sizeBytes || 0,
        md5_checksum: file.md5Checksum || null,
        position: maxPosition,
        queue_status: 'PENDING',
        retry_count: 0,
        max_retries: 3,
        discovered_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      };

      const added = await Repository.addDriveQueueItem(item);
      if (added) {
        newlyAddedItems.push(item);
      }
    }

    const currentTotalQueue = await Repository.getDriveQueueItems();

    return {
      success: true,
      folderId,
      totalDiscovered: discovery.totalFilesFound,
      newlyAdded: newlyAddedItems.length,
      alreadyTracked: discovery.totalFilesFound - newFiles.length,
      queueTotal: currentTotalQueue.length,
      totalPagesScanned: discovery.totalPagesScanned,
      items: currentTotalQueue,
    };
  }

  /**
   * Retrieves all items from the FIFO queue, optionally filtered by status.
   */
  static async getQueue(status?: DriveQueueStatus): Promise<DriveQueueItem[]> {
    return Repository.getDriveQueueItems(status);
  }

  /**
   * Retrieves the next pending video in strict FIFO order (oldest first, secondary sort on ID).
   */
  static async getNextPendingVideo(): Promise<DriveQueueItem | null> {
    return Repository.getNextPendingDriveQueueItem();
  }

  /**
   * Atomically acquires an execution lease on a video to prevent duplicate processing.
   */
  static async acquireVideoLease(
    driveFileId: string,
    leaseDurationMs: number = 300000
  ): Promise<{ acquired: boolean; leaseToken?: string }> {
    const leaseToken = `lease-${randomUUID()}`;
    const acquired = await Repository.acquireDriveQueueLease(
      driveFileId,
      leaseToken,
      leaseDurationMs
    );
    return {
      acquired,
      leaseToken: acquired ? leaseToken : undefined,
    };
  }

  /**
   * Releases an execution lease on a video, setting final PUBLISHED status or handling retry / FAILED.
   */
  static async releaseVideoLease(
    driveFileId: string,
    leaseToken: string,
    success: boolean,
    errorDetails?: string
  ): Promise<boolean> {
    return Repository.releaseDriveQueueLease(driveFileId, leaseToken, success, errorDetails);
  }

  /**
   * Marks a video as successfully published, records publication receipt, and idempotently credits daily IST quota.
   */
  static async recordPublicationSuccess(params: {
    driveFileId: string;
    leaseToken: string;
    youtubeVideoId: string;
    youtubeVideoUrl: string;
    privacyStatus?: 'private' | 'unlisted' | 'public';
    istDate: string;
    slotTimeIst?: string;
    publishedAtIso?: string;
    shortcode?: string;
    reservationId?: string;
  }): Promise<{ success: boolean; quota: DailyPublishingQuota }> {
    const {
      driveFileId,
      leaseToken,
      youtubeVideoId,
      youtubeVideoUrl,
      privacyStatus = 'private',
      istDate,
      slotTimeIst,
      publishedAtIso,
    } = params;

    // 1. Release lease and mark PUBLISHED
    const leaseReleased = await Repository.releaseDriveQueueLease(
      driveFileId,
      leaseToken,
      true
    );
    if (!leaseReleased) {
      throw new Error(`Failed to release lease or video was not in PROCESSING state: ${driveFileId}`);
    }

    // 2. Record upload receipt
    const uploadRecord: DriveUploadRecord = {
      id: `rcpt-${randomUUID()}`,
      drive_file_id: driveFileId,
      youtube_video_id: youtubeVideoId,
      youtube_video_url: youtubeVideoUrl,
      privacy_status: privacyStatus,
      ist_date: istDate,
      slot_time_ist: slotTimeIst || null,
      published_at: publishedAtIso || new Date().toISOString(),
    };
    await Repository.recordDriveUpload(uploadRecord);

    // 3. Idempotently credit daily publishing quota respecting configured daily_target & canonical aliases
    const scheduleSettings = await Repository.getPublishingScheduleSettings();
    const dailyLimit = Math.max(1, scheduleSettings.daily_target || 2);
    let resolvedShortcode = params.shortcode;
    if (!resolvedShortcode) {
      const qItems = await Repository.getDriveQueueItems();
      const matched = qItems.find((i) => i.drive_file_id === driveFileId);
      if (matched?.drive_filename) {
        const extracted = GlobalDuplicatePreventionService.extractShortcodeFromDriveFilename(
          matched.drive_filename,
          driveFileId
        );
        if (!extracted.startsWith('drv_')) {
          resolvedShortcode = extracted;
        }
      }
    }

    const creditRes = await GlobalPublishingGateService.recordConfirmedGlobalPublish({
      dateStrOverride: istDate,
      dailyLimit,
      youtubeVideoId,
      driveFileId,
      shortcode: resolvedShortcode || null,
      reservationId: params.reservationId,
    });

    return {
      success: true,
      quota: creditRes.quota,
    };
  }

  /**
   * Retrieves summary statistics for the FIFO queue.
   */
  static async getQueueStats(): Promise<DriveQueueStats> {
    const all = await Repository.getDriveQueueItems();
    const stats: DriveQueueStats = {
      total: all.length,
      pending: 0,
      processing: 0,
      published: 0,
      failed: 0,
      skipped: 0,
    };

    for (const item of all) {
      switch (item.queue_status) {
        case 'PENDING':
          stats.pending += 1;
          break;
        case 'PROCESSING':
          stats.processing += 1;
          break;
        case 'PUBLISHED':
          stats.published += 1;
          break;
        case 'FAILED':
          stats.failed += 1;
          break;
        case 'SKIPPED':
          stats.skipped += 1;
          break;
      }
    }

    return stats;
  }

  /**
   * Resets failed drive queue items back to PENDING.
   */
  static async retryFailedItem(driveFileId?: string): Promise<{ success: boolean; message: string; retriedCount: number }> {
    return await Repository.retryFailedDriveQueueItem(driveFileId);
  }
}
