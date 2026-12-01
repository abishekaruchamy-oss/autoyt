/**
 * BulkQueueService.ts
 * Bulk Instagram Reel URL Submission and Sequential Processing Queue Engine.
 * 
 * Strict Compliance:
 * - Validates and normalizes supported Instagram Reel URLs.
 * - Deduplicates repeated shortcodes within the batch.
 * - Enforces strict sequential processing (exactly 1 item at a time).
 * - Reuses existing PipelineService, cloud resolver, Drive archive, and YouTube upload.
 * - D1-backed atomic state transitions and lease coordination.
 * - Terminal failures do not block the remainder of the queue.
 * - Safe pause/resume controls.
 * - Idempotent retries (no duplicate jobs or YouTube uploads).
 */

import { Repository } from '../db/repository';
import { PipelineService } from '../services/pipelineService';
import { GlobalPublishingGateService } from '../services/globalPublishingGateService';
import { evaluatePerReelRights } from '../services/rightsPolicyService';
import { extractReelShortcode } from '../media/MediaResolver';
import { throttleResolverRequest } from '../media/rateLimiter';
import {
  BulkBatch,
  BulkQueueItem,
  BulkValidationResult,
  BulkValidationItem,
  BulkInvalidItem,
  BulkDuplicateItem,
  BulkSubmissionPayload,
  BulkQueueStatusResponse,
  BulkQueueProgressSummary,
  BulkQueueItemStatus,
} from '@/types';

export class BulkQueueService {
  /**
   * Validates and normalizes multiline Instagram Reel URLs before submission.
   * Extracts canonical shortcodes, strips tracking parameters, and deduplicates within the batch.
   */
  static validateUrls(rawUrlsText: string): BulkValidationResult {
    if (!rawUrlsText || typeof rawUrlsText !== 'string') {
      return {
        rawCount: 0,
        validCount: 0,
        invalidCount: 0,
        duplicateCount: 0,
        validItems: [],
        invalidItems: [],
        duplicateItems: [],
      };
    }

    const lines = rawUrlsText.split('\n');
    const validItems: BulkValidationItem[] = [];
    const invalidItems: BulkInvalidItem[] = [];
    const duplicateItems: BulkDuplicateItem[] = [];
    const seenShortcodes = new Map<string, number>();

    let lineNumber = 0;
    for (const rawLine of lines) {
      lineNumber++;
      const trimmed = rawLine.trim();
      if (!trimmed) continue; // Skip blank lines gracefully

      const extraction = extractReelShortcode(trimmed);
      if (!extraction.isValid || !extraction.shortcode) {
        invalidItems.push({
          line: lineNumber,
          rawText: trimmed,
          reason: extraction.error || 'Invalid Instagram Reel URL format. Must be instagram.com/reel/[code]',
        });
        continue;
      }

      const shortcode = extraction.shortcode;
      const canonicalUrl = extraction.canonicalUrl || `https://www.instagram.com/reel/${shortcode}/`;

      if (seenShortcodes.has(shortcode)) {
        const firstLine = seenShortcodes.get(shortcode)!;
        duplicateItems.push({
          line: lineNumber,
          rawText: trimmed,
          shortcode,
          reason: `Duplicate shortcode ${shortcode} (first appeared on line ${firstLine}) - deduplicated.`,
        });
      } else {
        seenShortcodes.set(shortcode, lineNumber);
        validItems.push({
          line: lineNumber,
          originalUrl: trimmed,
          normalizedUrl: canonicalUrl,
          shortcode,
        });
      }
    }

    return {
      rawCount: lineNumber,
      validCount: validItems.length,
      invalidCount: invalidItems.length,
      duplicateCount: duplicateItems.length,
      validItems,
      invalidItems,
      duplicateItems,
    };
  }

  /**
   * Submits a validated batch of URLs into the D1 queue.
   * Creates the BulkBatch record and ordered BulkQueueItem records.
   */
  static async submitBatch(
    payload: BulkSubmissionPayload,
    options?: { sandbox?: boolean }
  ): Promise<{
    success: boolean;
    batch?: BulkBatch;
    items?: BulkQueueItem[];
    validation: BulkValidationResult;
    error?: string;
  }> {
    // 1. Mandatory Explicit Per-Reel Rights Confirmation Check (standing policy does NOT bypass)
    if (!payload.confirmedRights) {
      const validation = this.validateUrls(payload.rawUrlsText);
      return {
        success: false,
        validation,
        error:
          'Compliance requirement: Explicit rights confirmation for these Reels is required before submitting a bulk queue.',
      };
    }

    // 2. Validate all URLs
    const validation = this.validateUrls(payload.rawUrlsText);
    if (validation.validCount === 0) {
      return {
        success: false,
        validation,
        error: 'No valid Instagram Reel URLs found to queue.',
      };
    }

    // 3. Create BulkBatch in D1
    const batch = await Repository.createBulkBatch({
      name: payload.batchName || `Batch of ${validation.validCount} Reels`,
      totalCount: validation.validCount + validation.invalidCount + validation.duplicateCount,
      validCount: validation.validCount,
      invalidCount: validation.invalidCount + validation.duplicateCount,
    });

    const decidedAt = new Date().toISOString();
    const operatorIdentity = payload.rightsOperatorIdentity?.trim() || 'operator-admin';
    const rightsEvidence =
      payload.rightsEvidence?.trim() || 'Operator explicit per-batch Reel rights confirmation';

    // 4. Add ordered queue items preserving submission order and explicit per-item rights state
    const items = await Repository.addBulkQueueItems(
      validation.validItems.map((v, idx) => ({
        batchId: batch.id,
        position: idx + 1,
        originalUrl: v.normalizedUrl,
        shortcode: v.shortcode,
        rightsConfirmed: true,
        rightsStatus: 'RIGHTS_CONFIRMED',
        rightsDecidedAt: decidedAt,
        rightsOperatorIdentity: operatorIdentity,
        rightsEvidence,
      }))
    );

    await Repository.logActivity(
      'SYNC_TRIGGERED',
      `Bulk Reel Queue batch created: ${validation.validCount} items queued for sequential processing.`,
      undefined,
      {
        batchId: batch.id,
        validCount: validation.validCount,
        invalidCount: validation.invalidCount,
        duplicateCount: validation.duplicateCount,
      }
    );

    return {
      success: true,
      batch,
      items,
      validation,
    };
  }

  /**
   * Retrieves status of the queue, active batch, and all ordered items.
   */
  static async getQueueStatus(batchId?: string): Promise<BulkQueueStatusResponse> {
    const batch = batchId
      ? await Repository.getBulkBatchById(batchId)
      : await Repository.getLatestBulkBatch();

    if (!batch) {
      return {
        success: true,
        activeBatch: null,
        summary: {
          totalSubmitted: 0,
          validUrls: 0,
          invalidUrls: 0,
          waiting: 0,
          processing: 0,
          completed: 0,
          failed: 0,
          skipped: 0,
          isPaused: false,
        },
        items: [],
        currentlyProcessingItem: null,
      };
    }

    // Ensure batch statistics are up to date
    const updatedBatch = (await Repository.recalculateBatchCounts(batch.id)) || batch;
    const items = await Repository.getBulkQueueItems(batch.id);

    // Hydrate each item with its associated UploadJob if present
    const hydratedItems: BulkQueueItem[] = await Promise.all(
      items.map(async (item) => {
        if (item.job_id) {
          const job = await Repository.getUploadJobById(item.job_id);
          return { ...item, job };
        }
        return item;
      })
    );

    const currentlyProcessing =
      hydratedItems.find((i) => i.status === 'PROCESSING') || null;

    const summary: BulkQueueProgressSummary = {
      totalSubmitted: updatedBatch.total_count,
      validUrls: updatedBatch.valid_count,
      invalidUrls: updatedBatch.invalid_count,
      waiting: updatedBatch.pending_count,
      processing: updatedBatch.processing_count,
      completed: updatedBatch.completed_count,
      failed: updatedBatch.failed_count,
      skipped: updatedBatch.skipped_count,
      isPaused: updatedBatch.is_paused,
    };

    return {
      success: true,
      activeBatch: updatedBatch,
      summary,
      items: hydratedItems,
      currentlyProcessingItem: currentlyProcessing,
    };
  }

  /**
   * Executes the next item in the sequential queue atomically.
   * Guarantees strict sequential processing (1 item at a time).
   * Reuses existing PipelineService.processSubmission.
   */
  static async processNext(options?: {
    sandbox?: boolean;
    mockStream?: boolean;
    force?: boolean;
    nowMs?: number;
  }): Promise<{
    processed: boolean;
    status: string;
    item?: BulkQueueItem | null;
    message?: string;
  }> {
    const isProductionEnv =
      process.env.ENVIRONMENT === 'production' ||
      process.env.AUTOSHORTS_PRODUCTION_MODE === 'true';

    if (isProductionEnv && (options?.sandbox || options?.mockStream)) {
      return {
        processed: false,
        status: 'PAUSED',
        message: '[PRODUCTION_GUARD] Sandbox and mock stream bypasses are forbidden in production.',
      };
    }

    // 0. Enforce atomic global publishing reservation BEFORE claiming a queue lease in live execution
    let reservationId: string | undefined;
    if (!options?.sandbox || isProductionEnv) {
      const gate = await GlobalPublishingGateService.evaluateAndReservePublishGate({
        nowMs: options?.nowMs,
        source: 'BULK_QUEUE',
      });
      if (!gate.allowed) {
        return {
          processed: false,
          status: gate.code === 'PAUSED' ? 'PAUSED' : 'QUOTA_HOLD',
          message: gate.reason,
        };
      }
      reservationId = gate.reservationId;
    }

    // 1. Claim next pending queue item with atomic lease
    const claim = await Repository.claimNextPendingQueueItem(180_000);

    if (!claim.item) {
      await GlobalPublishingGateService.releasePublishReservation(reservationId);
      if (claim.reason === 'QUEUE_PAUSED') {
        return { processed: false, status: 'PAUSED', message: 'Queue is currently paused.' };
      }
      if (claim.reason === 'NO_PENDING_ITEMS') {
        return { processed: false, status: 'IDLE', message: 'No pending items remaining in queue.' };
      }
      if (claim.reason === 'NO_BATCH') {
        return { processed: false, status: 'IDLE', message: 'No active bulk batch found.' };
      }
      if (claim.reason === 'RACE_LOST') {
        return { processed: false, status: 'BUSY', message: 'Concurrent claim in progress by another worker.' };
      }
      return { processed: false, status: 'IDLE', message: claim.reason || 'No items to process.' };
    }

    const item = claim.item;

    if (claim.reason === 'ITEM_ALREADY_PROCESSING') {
      await GlobalPublishingGateService.releasePublishReservation(reservationId);
      return {
        processed: false,
        status: 'BUSY',
        item,
        message: `Item #${item.position} (${item.shortcode}) is actively processing.`,
      };
    }

    // 2. Enforce explicit per-item / per-Reel rights before processing (never hardcode confirmedRights: true)
    const itemRightsEval = evaluatePerReelRights(item);
    if (!itemRightsEval.allowed) {
      await GlobalPublishingGateService.releasePublishReservation(reservationId);
      const failedItem = await Repository.updateBulkQueueItem(
        item.id,
        {
          status: 'FAILED',
          error_details: itemRightsEval.reason,
          lease_token: null,
          lease_expires_at: null,
          completed_at: new Date().toISOString(),
        },
        item.lease_token || undefined
      );
      return {
        processed: true,
        status: 'FAILED',
        item: failedItem || item,
        message: itemRightsEval.reason,
      };
    }

    // 3. Execute the claimed item using the existing PipelineService with sequential pacing
    try {
      await throttleResolverRequest();

      const job = await PipelineService.processSubmission(
        {
          reelUrl: item.original_url,
          confirmedRights: true,
          rightsEvidence: item.rights_evidence || undefined,
          rightsOperatorIdentity: item.rights_operator_identity || undefined,
        },
        {
          sandbox: options?.sandbox,
          mockStream: options?.mockStream,
          nowMs: options?.nowMs,
          existingReservationId: reservationId,
          queueContext: {
            itemId: item.id,
            leaseToken: item.lease_token || '',
          },
        }
      );

      const isCompleted = job.status === 'COMPLETED';
      const isDeferred = job.status === 'MEDIA_AVAILABLE';
      const isAmbiguous = job.status === 'AMBIGUOUS_UPLOAD';
      const isFailed = job.status === 'FAILED' || job.status === 'WAITING_FOR_AUTHORIZED_MEDIA' || isAmbiguous;

      let itemStatus: BulkQueueItemStatus = 'PROCESSING';
      let resultSummary: string | null = null;
      let errorDetails: string | null = null;

      if (isCompleted) {
        itemStatus = 'COMPLETED';
        resultSummary = job.youtube_video_id
          ? `YouTube Short: ${job.youtube_video_id}`
          : `Drive File: ${job.drive_file_id || 'Archived'}`;
      } else if (isDeferred) {
        itemStatus = 'PENDING';
        errorDetails = job.error_details || 'Held by publishing schedule gate.';
      } else if (isFailed) {
        itemStatus = 'FAILED';
        errorDetails = isAmbiguous
          ? job.error_details || 'RECONCILIATION_REQUIRED: Ambiguous upload held pending reconciliation.'
          : job.error_details || 'Processing failed.';
      }

      const releaseLease = isCompleted || isFailed || isDeferred;
      const updatedItem = await Repository.updateBulkQueueItem(
        item.id,
        {
          job_id: job.id,
          status: itemStatus,
          result_summary: resultSummary,
          error_details: errorDetails,
          completed_at: isCompleted || isFailed ? new Date().toISOString() : null,
          lease_token: releaseLease ? null : item.lease_token,
          lease_expires_at: releaseLease ? null : item.lease_expires_at,
        },
        item.lease_token || undefined
      );

      await Repository.recalculateBatchCounts(item.batch_id);

      await Repository.logActivity(
        isCompleted ? 'YOUTUBE_UPLOAD' : isFailed ? 'UPLOAD_FAILED' : 'SYNC_TRIGGERED',
        `Bulk Queue item #${item.position} (${item.shortcode}) finished with status: ${itemStatus}`,
        job.account_username,
        {
          batchId: item.batch_id,
          itemId: item.id,
          jobId: job.id,
          status: itemStatus,
          youtubeVideoId: job.youtube_video_id,
          driveFileId: job.drive_file_id,
        }
      );

      return {
        processed: true,
        status: itemStatus,
        item: updatedItem,
        message: `Item #${item.position} (${item.shortcode}) processed: ${itemStatus}`,
      };
    } catch (err: any) {
      await GlobalPublishingGateService.releasePublishReservation(reservationId);
      const errMsg = err instanceof Error ? err.message : String(err);
      const failedItem = await Repository.updateBulkQueueItem(
        item.id,
        {
          status: 'FAILED',
          error_details: errMsg,
          completed_at: new Date().toISOString(),
          lease_token: null,
          lease_expires_at: null,
        },
        item.lease_token || undefined
      );

      await Repository.recalculateBatchCounts(item.batch_id);

      await Repository.logActivity(
        'UPLOAD_FAILED',
        `Bulk Queue item #${item.position} (${item.shortcode}) encountered error: ${errMsg}`,
        undefined,
        {
          batchId: item.batch_id,
          itemId: item.id,
          error: errMsg,
        }
      );

      return {
        processed: true,
        status: 'FAILED',
        item: failedItem,
        message: `Item #${item.position} failed: ${errMsg}`,
      };
    }
  }

  /**
   * Pauses queue execution.
   */
  static async pauseQueue(batchId?: string): Promise<boolean> {
    const success = await Repository.pauseBulkQueue(batchId);
    if (success) {
      await Repository.logActivity('SETTINGS_UPDATED', 'Bulk Reel Queue paused by operator.');
    }
    return success;
  }

  /**
   * Resumes queue execution.
   */
  static async resumeQueue(batchId?: string): Promise<boolean> {
    const success = await Repository.resumeBulkQueue(batchId);
    if (success) {
      await Repository.logActivity('SETTINGS_UPDATED', 'Bulk Reel Queue resumed by operator.');
    }
    return success;
  }

  /**
   * Clears/cancels all pending items in the active batch.
   */
  static async clearPending(batchId?: string): Promise<{ clearedCount: number }> {
    const count = await Repository.clearPendingQueueItems(batchId);
    if (count > 0) {
      await Repository.logActivity(
        'SETTINGS_UPDATED',
        `Cancelled ${count} pending items in the Bulk Reel Queue.`
      );
    }
    return { clearedCount: count };
  }
}
