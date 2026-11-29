/**
 * apifyMediaStreamingService.ts
 * AutoShorts Zero-SSD Meta CDN to Google Drive Cloud-to-Cloud Streaming Engine
 *
 * Strict Compliance:
 * 1. Zero Local SSD: Streamed purely in bounded RAM chunk buffers. 0 bytes on disk.
 * 2. 36h Expiry Handling: Detects 403 / expired links, triggers single-item Apify re-scrape,
 *    retrieves fresh signed Meta CDN URL, and resumes acquisition.
 * 3. SSRF Protection: Strict regex domain validation (*.fbcdn.net).
 * 4. Google Drive Verification: Verifies completed upload via Drive API v3 metadata.
 * 5. Pipeline Handoff: Seamlessly bridges archived Reels into `drive_video_queue` for AI metadata & YouTube upload.
 */

import { randomUUID } from 'node:crypto';
import { Repository } from '../db/repository';
import { GoogleDriveService } from './googleDriveService';
import { ApifyService } from './apifyService';
import { NewReelMonitorService } from './newReelMonitorService';
import { decryptToken } from '@/lib/crypto';
import { MasterReel, InstagramSource, ApifyAccount, DriveQueueItem } from '@/types';

export interface ArchiveReelResult {
  success: boolean;
  shortcode: string;
  driveFileId?: string;
  driveFileUrl?: string;
  acquisitionStatus: 'ARCHIVED' | 'URL_EXPIRED' | 'FAILED' | 'SKIPPED';
  urlRefreshed?: boolean;
  error?: string;
}

export class ApifyMediaStreamingService {
  /**
   * Tests whether a signed Meta CDN URL is currently active and reachable.
   */
  static async probeMediaUrl(
    videoUrl: string,
    fetchFn: typeof fetch = fetch
  ): Promise<{ active: boolean; httpStatus: number; error?: string }> {
    try {
      const res = await fetchFn(videoUrl, {
        method: 'GET',
        headers: { Range: 'bytes=0-1023' },
        redirect: 'error',
      });
      return {
        active: res.status === 200 || res.status === 206,
        httpStatus: res.status,
      };
    } catch (err: any) {
      return {
        active: false,
        httpStatus: 0,
        error: err.message,
      };
    }
  }

  /**
   * Recovers a fresh signed CDN video URL for an expired Reel via a single targeted Apify scrape.
   */
  static async recoverFreshCdnUrl(
    shortcode: string,
    source: InstagramSource,
    account: ApifyAccount,
    fetchFn: typeof fetch = fetch
  ): Promise<{ success: boolean; freshUrl?: string; error?: string }> {
    const budgetSummary = await Repository.getApifyMonthlyBudgetSummary(account.id);
    const effectiveLimit = Math.min(account.monthly_budget_usd || 5.0, 5.0);
    if (budgetSummary.accountSpentUsd >= effectiveLimit || budgetSummary.monthlyRemainingUsd <= 0) {
      return {
        success: false,
        error: `Monthly Apify budget limit reached ($${budgetSummary.monthlySpentUsd.toFixed(2)} / $${budgetSummary.hardMonthlyCeilingUsd.toFixed(2)}). URL recovery skipped.`,
      };
    }

    const plainToken = decryptToken(account.encrypted_api_token);
    const actorId = source.scraper_actor_id || 'apify/instagram-scraper';

    const input = {
      directUrls: [`https://www.instagram.com/reel/${shortcode}/`],
      resultsType: 'reels' as const,
      resultsLimit: 1,
    };

    try {
      const run = await ApifyService.startActorRun(plainToken, actorId, input, { fetchFn });

      // Poll until finished (max 30s)
      let runStatus = await ApifyService.getRunStatus(plainToken, run.runId, fetchFn);
      let attempts = 0;
      while (runStatus.status === 'RUNNING' && attempts < 15) {
        await new Promise((r) => setTimeout(r, 2000));
        runStatus = await ApifyService.getRunStatus(plainToken, run.runId, fetchFn);
        attempts++;
      }

      const items = await ApifyService.getDatasetItems(plainToken, run.defaultDatasetId, {
        limit: 1,
        fetchFn,
      });

      if (!items || items.length === 0 || !items[0].videoUrl) {
        return { success: false, error: 'Apify did not return a valid videoUrl for shortcode.' };
      }

      const freshUrl = items[0].videoUrl;
      if (!NewReelMonitorService.isPermittedMetaCdnUrl(freshUrl)) {
        return { success: false, error: 'Returned fresh URL failed SSRF hostname validation.' };
      }

      // Update short-lived URL in database
      await Repository.updateMasterReelStatus(shortcode, {
        video_url: freshUrl,
        acquisition_status: 'PENDING',
      });

      return { success: true, freshUrl };
    } catch (err: any) {
      return { success: false, error: `Failed to refresh expired URL: ${err.message}` };
    }
  }

  /**
   * Streams an eligible Reel directly from Meta CDN into Google Drive with zero local SSD usage.
   */
  static async archiveReelToDrive(
    reel: MasterReel,
    driveAccessToken: string,
    options: {
      folderId?: string;
      folderName?: string;
      fetchFn?: typeof fetch;
    } = {}
  ): Promise<ArchiveReelResult> {
    const { fetchFn = fetch, folderName = 'Instagram Reels Backup' } = options;

    // Check if already archived
    if (reel.acquisition_status === 'ARCHIVED' && reel.drive_file_id) {
      return {
        success: true,
        shortcode: reel.shortcode,
        driveFileId: reel.drive_file_id,
        driveFileUrl: reel.drive_file_url || undefined,
        acquisitionStatus: 'ARCHIVED',
      };
    }

    let activeVideoUrl = reel.video_url;
    let urlRefreshed = false;

    // 1. Validate / Probe existing URL
    let isReachable = false;
    if (activeVideoUrl && NewReelMonitorService.isPermittedMetaCdnUrl(activeVideoUrl)) {
      const probe = await this.probeMediaUrl(activeVideoUrl, fetchFn);
      isReachable = probe.active;
    }

    // 2. Trigger Expired URL Recovery if inactive
    if (!isReachable) {
      const source = reel.source_id ? await Repository.getInstagramSource(reel.source_id) : null;
      let apifyAccount = reel.apify_account_id
        ? await Repository.getApifyAccount(reel.apify_account_id)
        : null;
      if (!apifyAccount) {
        apifyAccount = await Repository.getDefaultApifyAccount();
      }

      if (source && apifyAccount) {
        const refreshResult = await this.recoverFreshCdnUrl(
          reel.shortcode,
          source,
          apifyAccount,
          fetchFn
        );
        if (refreshResult.success && refreshResult.freshUrl) {
          activeVideoUrl = refreshResult.freshUrl;
          urlRefreshed = true;
          isReachable = true;
        }
      }
    }

    if (!isReachable || !activeVideoUrl) {
      await Repository.updateMasterReelStatus(reel.shortcode, {
        acquisition_status: 'URL_EXPIRED',
        last_error: 'Meta CDN signed URL expired and could not be refreshed.',
      });
      return {
        success: false,
        shortcode: reel.shortcode,
        acquisitionStatus: 'URL_EXPIRED',
        error: 'Video URL expired or unreachable.',
      };
    }

    // 3. Mark STREAMING
    await Repository.updateMasterReelStatus(reel.shortcode, {
      acquisition_status: 'STREAMING',
    });

    try {
      // 4. Resolve Google Drive Target Folder
      let targetFolderId = options.folderId;
      if (!targetFolderId) {
        targetFolderId = await GoogleDriveService.getOrCreateFolder(folderName, driveAccessToken);
      }

      const fileName = `${reel.source_username}_${reel.shortcode}.mp4`;

      // 5. Cloud-to-Cloud Stream (Zero SSD usage)
      const uploadResult = await GoogleDriveService.streamVideoToDrive(
        activeVideoUrl,
        fileName,
        targetFolderId,
        driveAccessToken
      );

      // 6. Verify Upload Metadata
      const fileMeta = await GoogleDriveService.getFileMetadata(
        uploadResult.fileId,
        driveAccessToken
      );
      if (!fileMeta || (fileMeta.sizeBytes && fileMeta.sizeBytes < 1000)) {
        throw new Error('Google Drive file verification failed: file size is invalid or zero.');
      }

      const nowIso = new Date().toISOString();

      // 7. Update master_reels with permanent Drive File ID
      await Repository.updateMasterReelStatus(reel.shortcode, {
        acquisition_status: 'ARCHIVED',
        drive_file_id: uploadResult.fileId,
        drive_file_url: uploadResult.webViewLink,
        drive_folder_id: targetFolderId,
        archived_at: nowIso,
        last_error: null,
      });

      // 8. Bridge to drive_video_queue (FIFO publishing queue)
      const existingQueueItems = await Repository.getDriveQueueItems();
      const maxPosition = existingQueueItems.reduce((max, i) => Math.max(max, i.position), 0);

      const queueItem: DriveQueueItem = {
        id: `dq_${randomUUID()}`,
        drive_file_id: uploadResult.fileId,
        drive_filename: fileName,
        drive_created_time: reel.original_published_at || nowIso,
        mime_type: 'video/mp4',
        size_bytes: fileMeta.sizeBytes || 0,
        md5_checksum: fileMeta.md5Checksum || null,
        position: maxPosition + 1,
        queue_status: 'PENDING',
        retry_count: 0,
        max_retries: 3,
        discovered_at: nowIso,
        created_at: nowIso,
        updated_at: nowIso,
      };

      await Repository.addDriveQueueItem(queueItem);

      return {
        success: true,
        shortcode: reel.shortcode,
        driveFileId: uploadResult.fileId,
        driveFileUrl: uploadResult.webViewLink,
        acquisitionStatus: 'ARCHIVED',
        urlRefreshed,
      };
    } catch (err: any) {
      await Repository.updateMasterReelStatus(reel.shortcode, {
        acquisition_status: 'FAILED',
        last_error: `Google Drive archiving failed: ${err.message}`,
        retry_count: (reel.retry_count || 0) + 1,
      });

      return {
        success: false,
        shortcode: reel.shortcode,
        acquisitionStatus: 'FAILED',
        error: err.message,
      };
    }
  }
}
