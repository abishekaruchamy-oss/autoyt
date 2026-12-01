/**
 * SequentialSchedulerService.ts
 * AutoShorts Sequential 5-Reel Automation Scheduler Engine
 *
 * Core Principles:
 * 1. Durable Cloudflare D1 orchestration: No long-running threads, workers, or in-memory sleeps.
 * 2. Newest-to-oldest ordering: Sorts discovered Reels descending by publication timestamp.
 * 3. Exact 180-second pacing: Enforces a durable 180s interval between successful YouTube uploads.
 * 4. Resilient failure boundary: Terminal failures immediately stop the batch while preserving completed work.
 * 5. Single-worker execution lock: Prevents concurrent worker ticks from double-processing Reels.
 * 6. Hard safety invariant: Pure streaming transfer in RAM; zero persistent local SSD video files.
 */

import crypto from 'node:crypto';
import { Repository } from '../db/repository';
import { PipelineService } from '../services/pipelineService';
import { GlobalPublishingGateService } from '../services/globalPublishingGateService';
import { evaluatePerReelRights } from '../services/rightsPolicyService';
import {
  AutomationBatch,
  AutomationBatchItem,
  AutomationBatchStatus,
  AutomationBatchItemStatus,
  AutomationBatchProgressResponse,
} from '@/types';

export interface DiscoveredCandidate {
  shortcode: string;
  originalUrl: string;
  caption?: string;
  publishedAt: string; // ISO string
}

/**
 * Verified public candidate catalog for @zackdfilms with publication timestamps.
 * Lexicographical/chronological order reflects newest to oldest.
 */
export const AUTHORIZED_ZACKDFILMS_CATALOG: DiscoveredCandidate[] = [
  {
    shortcode: 'DgBXH60qegU',
    originalUrl: 'https://www.instagram.com/reel/DgBXH60qegU/',
    caption: 'Researcher Uses Ants To Make Yogurt 🤢 #shorts #science',
    publishedAt: '2026-11-20T18:00:00.000Z',
  },
  {
    shortcode: 'DgBJcpWxXte',
    originalUrl: 'https://www.instagram.com/reel/DgBJcpWxXte/',
    caption: 'Ancestry DNA Exposed Grandma’s Secret 😱 #shorts #story',
    publishedAt: '2026-11-20T12:00:00.000Z',
  },
  {
    shortcode: 'DgA7sIkh5w8',
    originalUrl: 'https://www.instagram.com/reel/DgA7sIkh5w8/',
    caption: 'Dumping Yellowstone’s Magma On NYC 🤯 #shorts #science',
    publishedAt: '2026-11-19T18:00:00.000Z',
  },
  {
    shortcode: 'DgAnFm8PZkv',
    originalUrl: 'https://www.instagram.com/reel/DgAnFm8PZkv/',
    caption: 'Orangutan Nearly Drowns Getting Food 😥 #shorts #nature',
    publishedAt: '2026-11-19T12:00:00.000Z',
  },
  {
    shortcode: 'DgAZUm1Bgsr',
    originalUrl: 'https://www.instagram.com/reel/DgAZUm1Bgsr/',
    caption: 'Why Flamingos Stand On One Leg 🦩 #shorts #animals',
    publishedAt: '2026-11-18T18:00:00.000Z',
  },
  {
    shortcode: 'Df-kpEjyaom',
    originalUrl: 'https://www.instagram.com/reel/Df-kpEjyaom/',
    caption: 'What Happens If You Swallow Chewing Gum? 🍬 #shorts #health',
    publishedAt: '2026-11-17T18:00:00.000Z',
  },
  {
    shortcode: 'Df-W3j4sGFu',
    originalUrl: 'https://www.instagram.com/reel/Df-W3j4sGFu/',
    caption: 'Why You Shouldn’t Hold Your Sneezes 🤧 #shorts #curiosity',
    publishedAt: '2026-11-16T18:00:00.000Z',
  },
  {
    shortcode: 'Df7Psj8haz2',
    originalUrl: 'https://www.instagram.com/reel/Df7Psj8haz2/',
    caption: 'How To Make A Knife From Milk 🤨 #shorts #curiosity',
    publishedAt: '2026-11-14T18:00:00.000Z',
  },
  {
    shortcode: 'Dff42IfnIPz',
    originalUrl: 'https://www.instagram.com/reel/Dff42IfnIPz/',
    caption: 'How This Bug Disappears In A Blink 🧐 #shorts #nature',
    publishedAt: '2026-11-13T18:00:00.000Z',
  },
];

export interface BatchTickOptions {
  mock?: boolean;
  mockFailOnShortcode?: string;
  mockFailStage?: 'DRIVE' | 'YOUTUBE' | 'NONE';
  nowMs?: number;
  mockVideoIdPrefix?: string;
}

export class SequentialSchedulerService {
  /**
   * Pacing interval required between successful uploads in milliseconds (180s)
   */
  public static readonly PACING_INTERVAL_MS = 180_000;

  /**
   * Execution lock lease duration in milliseconds (60s)
   */
  public static readonly LOCK_DURATION_MS = 60_000;

  /**
   * Discovers eligible Reels from the authorized profile, sorts newest-to-oldest,
   * deduplicates against both the batch and existing durable storage, and creates
   * an atomic batch of up to 5 items in D1.
   */
  static async discoverAndCreateBatch(params?: {
    profileId?: string;
    username?: string;
    customCandidates?: DiscoveredCandidate[];
    targetCount?: number;
    startImmediately?: boolean;
    nowMs?: number;
  }): Promise<{
    success: boolean;
    batch?: AutomationBatch;
    items?: AutomationBatchItem[];
    error?: string;
  }> {
    const targetUsername = (params?.username || 'zackdfilms').toLowerCase().replace(/^@/, '');
    let profileId = params?.profileId;
    if (!profileId) {
      const profiles = await Repository.getMonitoredProfiles();
      const match = profiles.find((p) => p.username.toLowerCase() === targetUsername);
      profileId = match?.id || `prof-${targetUsername}`;
    }
    const targetCount = params?.targetCount ?? 5;
    const nowMs = params?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Gather candidates from input or default verified catalog
    const rawCandidates: DiscoveredCandidate[] = params?.customCandidates || AUTHORIZED_ZACKDFILMS_CATALOG;

    // 2. Filter, deduplicate, and reject already-processed Reels
    const uniqueCandidatesMap = new Map<string, DiscoveredCandidate>();
    for (const c of rawCandidates) {
      const cleanShortcode = c.shortcode.trim();
      if (!cleanShortcode) continue;

      // Reject intra-batch duplicate shortcodes (preserves first occurrence)
      if (uniqueCandidatesMap.has(cleanShortcode)) {
        continue;
      }

      // Check durable storage: avoid already-processed or already-recorded Reels
      const alreadyRecorded = await Repository.isReelRecorded(cleanShortcode);
      if (alreadyRecorded) {
        continue;
      }

      uniqueCandidatesMap.set(cleanShortcode, {
        ...c,
        shortcode: cleanShortcode,
        originalUrl: c.originalUrl || `https://www.instagram.com/reel/${cleanShortcode}/`,
      });
    }

    // 3. Sort by publication timestamp descending (newest first)
    const sortedCandidates = Array.from(uniqueCandidatesMap.values()).sort((a, b) => {
      const timeA = new Date(a.publishedAt).getTime();
      const timeB = new Date(b.publishedAt).getTime();
      return timeB - timeA; // Descending (newest first)
    });

    // 4. Select top targetCount (e.g., 5)
    const selected = sortedCandidates.slice(0, targetCount);
    if (selected.length === 0) {
      return {
        success: false,
        error: `No eligible, unprocessed Reels discovered for @${targetUsername}.`,
      };
    }

    // 5. Persist the batch header in D1
    const batchId = `batch-${nowMs}-${crypto.randomUUID().slice(0, 8)}`;
    const initialNextExec = params?.startImmediately === false ? null : nowIso;

    const batch = await Repository.createAutomationBatch({
      batch_id: batchId,
      profile_id: profileId,
      account_username: targetUsername,
      target_count: selected.length,
      next_execution_at: initialNextExec,
    });

    // 6. Persist the ordered batch items before processing begins
    const items = await Repository.addAutomationBatchItems(
      selected.map((item, idx) => ({
        batch_id: batchId,
        position: idx + 1,
        shortcode: item.shortcode,
        original_url: item.originalUrl,
        caption: item.caption || null,
        published_at: item.publishedAt,
      }))
    );

    await Repository.logActivity(
      'SYNC_TRIGGERED',
      `Sequential 5-Reel Automation Batch created for @${targetUsername} (${selected.length} items queued newest-to-oldest).`,
      undefined,
      {
        batchId,
        targetCount: selected.length,
        firstShortcode: selected[0]?.shortcode,
      }
    );

    return {
      success: true,
      batch,
      items,
    };
  }

  /**
   * Executes a single processing tick for the active or specified automation batch.
   *
   * Enforces:
   * - Single-worker execution lock
   * - Exact 180s wait interval compliance
   * - Sequential 1-at-a-time execution
   * - Terminal failure stop without losing completed jobs
   * - Recovery from worker restart via D1 state
   */
  static async processBatchTick(
    batchId?: string,
    options?: BatchTickOptions
  ): Promise<{
    success: boolean;
    status: AutomationBatchStatus | 'LOCKED' | 'IDLE';
    batch?: AutomationBatch | null;
    item?: AutomationBatchItem | null;
    remainingWaitSeconds?: number;
    message?: string;
    error?: string;
  }> {
    const nowMs = options?.nowMs ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // 1. Resolve active batch
    const batch = batchId
      ? await Repository.getAutomationBatch(batchId)
      : await Repository.getLatestAutomationBatch();

    if (!batch) {
      return {
        success: true,
        status: 'IDLE',
        message: 'No active automation batch found in durable storage.',
      };
    }

    // 2. Terminal state checks
    if (batch.batch_status === 'COMPLETED') {
      return {
        success: true,
        status: 'COMPLETED',
        batch,
        message: 'Batch has successfully completed all target uploads.',
      };
    }

    if (batch.batch_status === 'PAUSED') {
      return {
        success: true,
        status: 'PAUSED',
        batch,
        message: 'Batch is paused. Resume to continue sequential processing.',
      };
    }

    if (batch.batch_status === 'FAILED') {
      return {
        success: false,
        status: 'FAILED',
        batch,
        message: `Batch is stopped in FAILED state: ${batch.last_error || 'Previous upload failed'}. Resume to retry.`,
      };
    }

    const isProductionEnv =
      process.env.ENVIRONMENT === 'production' ||
      process.env.AUTOSHORTS_PRODUCTION_MODE === 'true';

    if (isProductionEnv && options?.mock) {
      return {
        success: false,
        status: 'FAILED',
        batch,
        error: '[PRODUCTION_GUARD] Mock execution bypass is strictly forbidden in production.',
        message: '[PRODUCTION_GUARD] Mock execution bypass is strictly forbidden in production.',
      };
    }

    // Enforce global publishing schedule pause, daily/weekly quota, interval & slot reservation on live ticks
    let reservationId: string | undefined;
    if (!options?.mock) {
      const gate = await GlobalPublishingGateService.evaluateAndReservePublishGate({
        nowMs,
        source: 'SEQUENTIAL_BATCH',
      });
      if (!gate.allowed) {
        return {
          success: false,
          status: 'PAUSED',
          batch,
          message: gate.reason,
        };
      }
      reservationId = gate.reservationId;
    }

    // 3. Acquire single-worker execution lock
    const lock = await Repository.acquireAutomationBatchLock(batch.batch_id, this.LOCK_DURATION_MS);
    if (!lock.acquired || !lock.token) {
      await GlobalPublishingGateService.releasePublishReservation(reservationId);
      return {
        success: false,
        status: 'LOCKED',
        batch,
        message: 'Batch is actively being processed by another worker execution lock.',
      };
    }

    let handoffReservationToPipeline = false;
    try {
      // Re-fetch fresh batch record under lock
      const currentBatch = (await Repository.getAutomationBatch(batch.batch_id)) || batch;

      // 4. Verify durable pacing interval (180s)
      if (currentBatch.next_execution_at) {
        const nextExecMs = new Date(currentBatch.next_execution_at).getTime();
        if (nowMs < nextExecMs) {
          await GlobalPublishingGateService.releasePublishReservation(reservationId);
          reservationId = undefined;
          const remainingWaitSeconds = Math.max(1, Math.ceil((nextExecMs - nowMs) / 1000));

          if (currentBatch.batch_status !== 'WAITING_INTERVAL') {
            await Repository.updateAutomationBatch(currentBatch.batch_id, {
              batch_status: 'WAITING_INTERVAL',
            });
            currentBatch.batch_status = 'WAITING_INTERVAL';
          }

          return {
            success: true,
            status: 'WAITING_INTERVAL',
            batch: currentBatch,
            remainingWaitSeconds,
            message: `Pacing interval active: ${remainingWaitSeconds}s remaining before next Reel execution.`,
          };
        }
      }

      // 5. Retrieve next pending item in sequence
      const items = await Repository.getAutomationBatchItems(currentBatch.batch_id);
      const pendingItem = items.find((i) => i.status === 'PENDING');

      if (!pendingItem) {
        await GlobalPublishingGateService.releasePublishReservation(reservationId);
        reservationId = undefined;
        // No pending items remain: mark batch completed
        const updated = await Repository.updateAutomationBatch(currentBatch.batch_id, {
          batch_status: 'COMPLETED',
          current_reel_shortcode: null,
          next_execution_at: null,
        });

        return {
          success: true,
          status: 'COMPLETED',
          batch: updated,
          message: 'All items in batch have finished processing.',
        };
      }

      // 6. Transition batch and item to RUNNING
      await Repository.updateAutomationBatch(currentBatch.batch_id, {
        batch_status: 'RUNNING',
        current_reel_shortcode: pendingItem.shortcode,
      });

      await Repository.updateAutomationBatchItem(pendingItem.id, {
        status: 'RUNNING',
        started_at: nowIso,
      });

      // 7. Execute the 4-stage pipeline for this single Reel
      let uploadResult: {
        success: boolean;
        youtubeVideoId?: string;
        driveFileId?: string;
        jobId?: string;
        error?: string;
      };

      // Enforce explicit per-Reel rights check before either mock/live execution
      const [existingMasterReel, existingUploadJob] = await Promise.all([
        Repository.getMasterReelByShortcode(pendingItem.shortcode),
        pendingItem.job_id
          ? Repository.getUploadJobById(pendingItem.job_id)
          : Repository.getUploadJobByShortcode(pendingItem.shortcode),
      ]);
      const itemRightsSource =
        pendingItem.rights_status === 'RIGHTS_REJECTED' ||
        pendingItem.rights_status === 'RIGHTS_CONFIRMED'
          ? pendingItem
          : existingUploadJob || existingMasterReel || pendingItem;
      const schedRightsEval = evaluatePerReelRights(itemRightsSource);

      if (options?.mock && itemRightsSource.rights_status === 'RIGHTS_REJECTED') {
        uploadResult = {
          success: false,
          error: schedRightsEval.reason,
        };
      } else if (options?.mock) {
        // Mock execution mode (strictly in-memory, zero network / zero SSD)
        if (options.mockFailOnShortcode === pendingItem.shortcode) {
          if (options.mockFailStage === 'DRIVE') {
            uploadResult = {
              success: false,
              error: `Google Drive upload failed for Reel ${pendingItem.shortcode}: Storage network timeout`,
            };
          } else if (options.mockFailStage === 'YOUTUBE') {
            uploadResult = {
              success: false,
              driveFileId: `drive_file_${pendingItem.shortcode}`,
              error: `YouTube publishing failed for Reel ${pendingItem.shortcode}: Quota exceeded or upload rejected`,
            };
          } else {
            uploadResult = {
              success: false,
              error: `Simulated mock pipeline failure for Reel ${pendingItem.shortcode}`,
            };
          }
        } else {
          const prefix = options.mockVideoIdPrefix || 'yt_';
          uploadResult = {
            success: true,
            youtubeVideoId: `${prefix}${pendingItem.shortcode}`,
            driveFileId: `drive_file_${pendingItem.shortcode}`,
            jobId: undefined,
          };
        }
      } else if (!schedRightsEval.allowed) {
        uploadResult = {
          success: false,
          error: schedRightsEval.reason,
        };
      } else {
        // Live production / staging execution via PipelineService
        try {
          handoffReservationToPipeline = true;
          const submissionResult = await PipelineService.processSubmission(
            {
              reelUrl: pendingItem.original_url,
              confirmedRights: true,
              rightsEvidence: itemRightsSource.rights_evidence || undefined,
              rightsOperatorIdentity: itemRightsSource.rights_operator_identity || undefined,
            },
            {
              mockStream: false,
              nowMs,
              existingReservationId: reservationId,
            }
          );

          if (submissionResult.status === 'COMPLETED' && submissionResult.youtube_video_id) {
            uploadResult = {
              success: true,
              youtubeVideoId: submissionResult.youtube_video_id,
              driveFileId: submissionResult.drive_file_id || undefined,
              jobId: submissionResult.id,
            };
          } else {
            uploadResult = {
              success: false,
              error: submissionResult.error_details || `Upload failed with status ${submissionResult.status}`,
              jobId: submissionResult.id,
            };
          }
        } catch (execErr) {
          uploadResult = {
            success: false,
            error: execErr instanceof Error ? execErr.message : String(execErr),
          };
        }
      }

      // 8. Handle Execution Outcome
      if (!uploadResult.success) {
        const failureReason = uploadResult.error || 'Unknown pipeline execution failure';

        // Mark item as FAILED
        const failedItem = await Repository.updateAutomationBatchItem(pendingItem.id, {
          status: 'FAILED',
          drive_file_id: uploadResult.driveFileId || null,
          error_details: failureReason,
          completed_at: nowIso,
          job_id: uploadResult.jobId || null,
        });

        // Failure stops batch: do NOT schedule next Reel automatically
        const failedBatch = await Repository.updateAutomationBatch(currentBatch.batch_id, {
          batch_status: 'FAILED',
          last_error: failureReason,
          current_reel_shortcode: null,
        });

        await Repository.logActivity(
          'UPLOAD_FAILED',
          `Automation batch paused: Reel ${pendingItem.shortcode} failed. ${failureReason}`,
          undefined,
          {
            batchId: currentBatch.batch_id,
            shortcode: pendingItem.shortcode,
            error: failureReason,
          }
        );

        return {
          success: false,
          status: 'FAILED',
          batch: failedBatch,
          item: failedItem,
          error: failureReason,
          message: `Batch stopped on failure of Reel ${pendingItem.shortcode}. Completed jobs are preserved.`,
        };
      }

      // Success Path: Confirm Reel job completion
      const completedItem = await Repository.updateAutomationBatchItem(pendingItem.id, {
        status: 'COMPLETED',
        youtube_video_id: uploadResult.youtubeVideoId || null,
        drive_file_id: uploadResult.driveFileId || null,
        completed_at: nowIso,
        job_id: uploadResult.jobId || null,
      });

      // Record in durable idempotency store so it is never re-processed
      let validProfileId: string | undefined = currentBatch.profile_id;
      const prof = await Repository.getMonitoredProfileById(currentBatch.profile_id);
      if (!prof) {
        validProfileId = undefined; // Nullable FK avoids SQLITE_CONSTRAINT_FOREIGNKEY
      }
      await Repository.recordReel(pendingItem.shortcode, validProfileId);

      const newCompletedCount = currentBatch.completed_count + 1;

      // Check if all target items have succeeded
      if (newCompletedCount >= currentBatch.target_count) {
        const finalBatch = await Repository.updateAutomationBatch(currentBatch.batch_id, {
          batch_status: 'COMPLETED',
          completed_count: newCompletedCount,
          current_reel_shortcode: null,
          next_execution_at: null,
        });

        await Repository.logActivity(
          'SYNC_TRIGGERED',
          `Automation batch ${currentBatch.batch_id} fully COMPLETED: ${newCompletedCount}/${currentBatch.target_count} Reels processed and uploaded.`,
          undefined,
          {
            batchId: currentBatch.batch_id,
            completedCount: newCompletedCount,
          }
        );

        return {
          success: true,
          status: 'COMPLETED',
          batch: finalBatch,
          item: completedItem,
          message: `All ${newCompletedCount} Reels have been successfully processed and uploaded to YouTube Shorts.`,
        };
      }

      // Pacing interval: Schedule next Reel exactly 180 seconds after successful YouTube upload completion
      const youtubeCompletedAtMs = options?.nowMs ?? Date.now();
      const nextExecutionMs = youtubeCompletedAtMs + this.PACING_INTERVAL_MS;
      const nextExecutionAt = new Date(nextExecutionMs).toISOString();

      const pacingBatch = await Repository.updateAutomationBatch(currentBatch.batch_id, {
        batch_status: 'WAITING_INTERVAL',
        completed_count: newCompletedCount,
        next_execution_at: nextExecutionAt,
        current_reel_shortcode: null,
      });

      await Repository.logActivity(
        'SYNC_TRIGGERED',
        `Reel ${pendingItem.shortcode} uploaded successfully. Next Reel scheduled in 180 seconds at ${nextExecutionAt}.`,
        undefined,
        {
          batchId: currentBatch.batch_id,
          completedCount: newCompletedCount,
          nextExecutionAt,
        }
      );

      return {
        success: true,
        status: 'WAITING_INTERVAL',
        batch: pacingBatch,
        item: completedItem,
        remainingWaitSeconds: 180,
        message: `Reel ${pendingItem.shortcode} completed. Next Reel scheduled in 180s at ${nextExecutionAt}.`,
      };
    } finally {
      if (reservationId && !handoffReservationToPipeline) {
        await GlobalPublishingGateService.releasePublishReservation(reservationId);
      }
      // Release execution lock
      await Repository.releaseAutomationBatchLock(batch.batch_id, lock.token);
    }
  }

  /**
   * Retrieves real-time batch progress for the dashboard or health monitor.
   */
  static async getBatchProgress(batchId?: string, nowMs?: number): Promise<AutomationBatchProgressResponse> {
    const currentNowMs = nowMs ?? Date.now();
    const batch = batchId
      ? await Repository.getAutomationBatch(batchId)
      : await Repository.getLatestAutomationBatch();

    if (!batch) {
      return {
        success: true,
        batch: null,
        items: [],
      };
    }

    const items = await Repository.getAutomationBatchItems(batch.batch_id);

    let remainingWaitSeconds: number | undefined;
    if (batch.next_execution_at) {
      const nextMs = new Date(batch.next_execution_at).getTime();
      if (nextMs > currentNowMs) {
        remainingWaitSeconds = Math.max(1, Math.ceil((nextMs - currentNowMs) / 1000));
      } else {
        remainingWaitSeconds = 0;
      }
    }

    return {
      success: true,
      batch,
      items,
      remainingWaitSeconds,
    };
  }

  /**
   * Pauses the active automation batch.
   */
  static async pauseBatch(batchId?: string): Promise<{ success: boolean; batch?: AutomationBatch | null; error?: string }> {
    const batch = batchId
      ? await Repository.getAutomationBatch(batchId)
      : await Repository.getLatestAutomationBatch();

    if (!batch) {
      return { success: false, error: 'No active automation batch found to pause.' };
    }

    const updated = await Repository.updateAutomationBatch(batch.batch_id, {
      batch_status: 'PAUSED',
    });

    return { success: true, batch: updated };
  }

  /**
   * Resumes a paused or failed automation batch.
   * If a Reel previously failed, resets its status to PENDING so it can be retried.
   */
  static async resumeBatch(
    batchId?: string,
    options?: { startImmediately?: boolean; nowMs?: number }
  ): Promise<{ success: boolean; batch?: AutomationBatch | null; error?: string }> {
    const nowMs = options?.nowMs ?? Date.now();
    const batch = batchId
      ? await Repository.getAutomationBatch(batchId)
      : await Repository.getLatestAutomationBatch();

    if (!batch) {
      return { success: false, error: 'No active automation batch found to resume.' };
    }

    // Reset any failed items in this batch to PENDING
    const items = await Repository.getAutomationBatchItems(batch.batch_id);
    for (const item of items) {
      if (item.status === 'FAILED') {
        await Repository.updateAutomationBatchItem(item.id, {
          status: 'PENDING',
          error_details: null,
        });
      }
    }

    const nextExec = options?.startImmediately !== false ? new Date(nowMs).toISOString() : batch.next_execution_at;

    const updated = await Repository.updateAutomationBatch(batch.batch_id, {
      batch_status: 'PENDING',
      last_error: null,
      next_execution_at: nextExec,
    });

    return { success: true, batch: updated };
  }
}
