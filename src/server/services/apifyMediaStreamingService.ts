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
import { resolveSafeFetch } from '@/lib/security';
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

export interface RecoverCdnOptions {
  idempotencyKey?: string;
  estimatedChargeUsd?: number;
  pollIntervalMs?: number;
  maxPollAttempts?: number;
}

const inFlightCdnRecoveries = new Map<
  string,
  Promise<{
    success: boolean;
    freshUrl?: string;
    reservationId?: string;
    runId?: string;
    code?: string;
    timedOut?: boolean;
    error?: string;
  }>
>();

export class ApifyMediaStreamingService {
  /**
   * Tests whether a signed Meta CDN URL is currently active and reachable.
   */
  static async probeMediaUrl(
    videoUrl: string,
    fetchFn?: typeof fetch
  ): Promise<{ active: boolean; httpStatus: number; error?: string }> {
    const safeFetch = resolveSafeFetch(fetchFn);
    try {
      const res = await safeFetch(videoUrl, {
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
   * Uses atomic D1 budget reservation, unique idempotency keys, and deterministic settlement
   * across success, failure, timeout, and interrupted polling.
   */
  static async recoverFreshCdnUrl(
    shortcode: string,
    source: InstagramSource,
    account: ApifyAccount,
    fetchFn?: typeof fetch,
    options: RecoverCdnOptions = {}
  ): Promise<{
    success: boolean;
    freshUrl?: string;
    reservationId?: string;
    runId?: string;
    code?: string;
    timedOut?: boolean;
    error?: string;
  }> {
    const safeFetch = resolveSafeFetch(fetchFn);
    const cleanShortcode = shortcode.trim();
    const idempotencyKey =
      options.idempotencyKey?.trim() || `cdn_rec_${cleanShortcode}_${randomUUID()}`;
    const flightKey = `${account.id}:${cleanShortcode}:${idempotencyKey}`;

    const existingFlight = inFlightCdnRecoveries.get(flightKey);
    if (existingFlight) {
      return existingFlight;
    }

    const work = (async () => {
      const estimatedChargeUsd = Math.max(
        0.005,
        Math.min(0.1, Number(options.estimatedChargeUsd ?? 0.02))
      );
      const actorId = source.scraper_actor_id || 'apify/instagram-scraper';
      const pollIntervalMs = Math.max(0, Math.min(5000, Number(options.pollIntervalMs ?? 2000)));
      const maxPollAttempts = Math.max(1, Math.min(20, Number(options.maxPollAttempts ?? 15)));

      let reservationId: string;
      let reservedChargeUsd: number;
      try {
        const reservation = await Repository.reserveApifyBudgetAtomic({
          accountId: account.id,
          actorId,
          shortcode: cleanShortcode,
          estimatedChargeUsd,
          idempotencyKey,
        });

        if (!reservation.reserved) {
          return {
            success: false,
            code: reservation.code,
            error: reservation.reason,
          };
        }

        if (reservation.alreadyReserved) {
          return {
            success: false,
            reservationId: reservation.reservationId,
            code: 'DUPLICATE_RECOVERY_REQUEST',
            error: `Recovery request with idempotency key '${idempotencyKey}' already reserved budget; skipped duplicate run.`,
          };
        }

        reservationId = reservation.reservationId;
        reservedChargeUsd = reservation.reservedChargeUsd;
      } catch (budgetErr: any) {
        // Fail closed when budget cannot be confirmed
        return {
          success: false,
          code: 'APIFY_BUDGET_UNCONFIRMED',
          error: `Fail-closed: Unable to confirm/reserve Apify budget (${budgetErr?.message || String(budgetErr)}).`,
        };
      }

      let startedRunId: string | null = null;
      let datasetId: string | null = null;
      let settled = false;

      const settleReservation = async (
        runId: string,
        actualUsd: number,
        datasetItemsCount: number,
        durationSeconds?: number | null
      ) => {
        if (settled) return;
        settled = true;
        await Repository.finalizeApifyBudgetReservation({
          reservationId,
          accountId: account.id,
          runId,
          reservedChargeUsd,
          actualChargeUsd: actualUsd,
          datasetItemsCount,
          durationSeconds,
        });
      };

      const input = {
        directUrls: [`https://www.instagram.com/reel/${cleanShortcode}/`],
        resultsType: 'reels' as const,
        resultsLimit: 1,
      };

      try {
        const plainToken = decryptToken(account.encrypted_api_token);
        const run = await ApifyService.startActorRun(plainToken, actorId, input, { fetchFn: safeFetch });
        startedRunId = run.runId;
        datasetId = run.defaultDatasetId;

        let runStatus = await ApifyService.getRunStatus(plainToken, startedRunId, safeFetch);
        let attempts = 0;
        while (
          (runStatus.status === 'RUNNING' || runStatus.status === 'READY') &&
          attempts < maxPollAttempts
        ) {
          if (pollIntervalMs > 0) {
            await new Promise((r) => setTimeout(r, pollIntervalMs));
          }
          runStatus = await ApifyService.getRunStatus(plainToken, startedRunId, safeFetch);
          attempts++;
        }

        const billedUsd =
          typeof runStatus.usageTotalUsd === 'number' && runStatus.usageTotalUsd > 0
            ? runStatus.usageTotalUsd
            : reservedChargeUsd;

        if (runStatus.status === 'TIMED_OUT' || runStatus.status === 'RUNNING' || runStatus.status === 'READY') {
          await settleReservation(
            startedRunId,
            billedUsd,
            0,
            runStatus.stats?.runTimeSecs ?? null
          );
          return {
            success: false,
            reservationId,
            runId: startedRunId,
            timedOut: true,
            code: 'APIFY_RUN_TIMEOUT',
            error: `Apify recovery run ${startedRunId} ended in ${runStatus.status}; budget reservation reconciled ($${billedUsd.toFixed(4)}).`,
          };
        }

        if (runStatus.status !== 'SUCCEEDED') {
          const failureUsd =
            typeof runStatus.usageTotalUsd === 'number' && runStatus.usageTotalUsd > 0
              ? runStatus.usageTotalUsd
              : 0;
          await settleReservation(
            startedRunId,
            failureUsd,
            0,
            runStatus.stats?.runTimeSecs ?? null
          );
          return {
            success: false,
            reservationId,
            runId: startedRunId,
            code: 'APIFY_RUN_FAILED',
            error: `Apify recovery run ${startedRunId} finished with status ${runStatus.status}.`,
          };
        }

        const resolvedDatasetId = runStatus.defaultDatasetId || datasetId;
        const items = await ApifyService.getDatasetItems(plainToken, resolvedDatasetId, {
          limit: 1,
          fetchFn: safeFetch,
        });

        await settleReservation(
          startedRunId,
          billedUsd,
          items.length,
          runStatus.stats?.runTimeSecs ?? null
        );

        if (!items || items.length === 0 || !items[0].videoUrl) {
          return {
            success: false,
            reservationId,
            runId: startedRunId,
            error: 'Apify did not return a valid videoUrl for shortcode.',
          };
        }

        const freshUrl = items[0].videoUrl;
        if (!NewReelMonitorService.isPermittedMetaCdnUrl(freshUrl)) {
          return {
            success: false,
            reservationId,
            runId: startedRunId,
            error: 'Returned fresh URL failed SSRF hostname validation.',
          };
        }

        // Preserve existing per-Reel rights_status/rights_confirmed — never reconstruct rights
        await Repository.updateMasterReelStatus(cleanShortcode, {
          video_url: freshUrl,
          acquisition_status: 'PENDING',
          apify_account_id: account.id,
          apify_run_id: startedRunId,
          apify_dataset_id: resolvedDatasetId,
        });

        return {
          success: true,
          freshUrl,
          reservationId,
          runId: startedRunId,
        };
      } catch (err: any) {
        if (!settled) {
          // Interrupted polling or network error after run started retains conservative reserve,
          // while pre-start failure releases reservation back to $0.00.
          const fallbackUsd = startedRunId ? reservedChargeUsd : 0;
          await settleReservation(startedRunId || `failed_${idempotencyKey}`, fallbackUsd, 0).catch(
            () => {}
          );
        }
        return {
          success: false,
          reservationId,
          runId: startedRunId || undefined,
          error: `Failed to refresh expired URL: ${err.message}`,
        };
      }
    })();

    inFlightCdnRecoveries.set(flightKey, work);
    try {
      return await work;
    } finally {
      inFlightCdnRecoveries.delete(flightKey);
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
    const { fetchFn, folderName = 'Instagram Reels Backup' } = options;
    const safeFetch = resolveSafeFetch(fetchFn);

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
      const probe = await this.probeMediaUrl(activeVideoUrl, safeFetch);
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
          safeFetch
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
