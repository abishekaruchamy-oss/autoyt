/**
 * DriveShortsSchedulerService.ts
 * AutoShorts IST 5-Slot Daily Shorts Publishing Scheduler
 *
 * Core Architecture & Invariants:
 * 1. IST Calendar Day Enforcement: Strictly uses Indian Standard Time (Asia/Kolkata, UTC+5:30)
 *    for all daily quota boundaries and slot calculations. Quota resets at 00:00 IST (18:30 UTC).
 * 2. 5 Evenly Distributed Daily Slots:
 *    - Slot 1: 08:00 IST (02:30 UTC)
 *    - Slot 2: 11:00 IST (05:30 UTC)
 *    - Slot 3: 14:00 IST (08:30 UTC)
 *    - Slot 4: 17:00 IST (11:30 UTC)
 *    - Slot 5: 20:00 IST (14:30 UTC)
 * 3. Daily Publishing Cap: Maximum 5 successful YouTube Shorts per IST calendar day.
 * 4. Self-Healing & Catch-Up Resiliency: If worker executions are delayed, the scheduler
 *    identifies unsatisfied elapsed slots and catches up without skipping videos or exceeding 5/day.
 * 5. Strict FIFO Queue Dispatch: Oldest Drive video creation time processed first, secondary sort on file ID.
 * 6. Single-Worker Concurrency Lock: Prevents overlapping worker ticks from duplicate executions.
 */

import { Repository } from '../db/repository';
import { DriveFifoQueueService } from './DriveFifoQueueService';
import { DriveShortsPipeline, PublishVideoOptions } from '../pipeline/DriveShortsPipeline';
import {
  getValidDriveAccessToken,
  getValidYouTubeAccessToken,
} from '../services/googleAuthService';
import {
  DriveQueueItem,
  DailyPublishingQuota,
} from '@/types';

export const PUBLISHING_SLOTS_IST = [
  '08:00',
  '11:00',
  '14:00',
  '17:00',
  '20:00',
] as const;

export type PublishingSlot = (typeof PUBLISHING_SLOTS_IST)[number];

export const MAX_DAILY_UPLOADS = 5;

export interface IstTimeContext {
  istDate: string; // 'YYYY-MM-DD'
  istTime: string; // 'HH:MM:SS'
  hour: number;
  minute: number;
  second: number;
  timeInMinutes: number;
  epochMs: number;
}

export interface SlotEvaluationResult {
  isDue: boolean;
  reason: 'SLOT_DUE' | 'WAITING_FOR_NEXT_SLOT' | 'DAILY_CAP_REACHED' | 'BEFORE_FIRST_SLOT';
  currentDueSlot: PublishingSlot | null;
  nextSlotTime: string | null;
  publishedToday: number;
  eligibleSlotsCount: number;
  maxLimit: number;
}

export interface SchedulerTickOptions {
  nowMs?: number;
  forceSlot?: boolean;
  driveFolderId?: string;
  driveAccessToken?: string;
  youtubeAccessToken?: string;
  geminiApiKey?: string;
  mock?: boolean;
  mockVideoId?: string;
  fetchFn?: typeof fetch;
  skipDriveSync?: boolean;
}

export interface SchedulerTickResult {
  status: 'PUBLISHED' | 'IDLE' | 'QUEUE_EMPTY' | 'DAILY_CAP_REACHED' | 'LOCKED' | 'FAILED';
  message: string;
  istDate: string;
  istTime: string;
  slot?: PublishingSlot | null;
  publishedToday?: number;
  maxLimit?: number;
  nextSlot?: string | null;
  publishedVideo?: {
    driveFileId: string;
    driveFilename: string;
    youtubeVideoId?: string;
    youtubeVideoUrl?: string;
    title?: string;
    caption?: string;
  };
  error?: string;
}

export class DriveShortsSchedulerService {
  public static readonly SLOTS = PUBLISHING_SLOTS_IST;
  public static readonly DAILY_CAP = MAX_DAILY_UPLOADS;

  /**
   * Converts UTC epoch milliseconds to Indian Standard Time (Asia/Kolkata, UTC+5:30) context.
   */
  static getIstContext(nowMs: number = Date.now()): IstTimeContext {
    // IST is UTC + 5h 30m (+19,800,000 ms)
    const istOffsetMs = (5 * 60 + 30) * 60 * 1000;
    const istDateObj = new Date(nowMs + istOffsetMs);

    const year = istDateObj.getUTCFullYear();
    const month = String(istDateObj.getUTCMonth() + 1).padStart(2, '0');
    const day = String(istDateObj.getUTCDate()).padStart(2, '0');
    const hour = istDateObj.getUTCHours();
    const minute = istDateObj.getUTCMinutes();
    const second = istDateObj.getUTCSeconds();

    const istDate = `${year}-${month}-${day}`;
    const istTime = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
    const timeInMinutes = hour * 60 + minute;

    return {
      istDate,
      istTime,
      hour,
      minute,
      second,
      timeInMinutes,
      epochMs: nowMs,
    };
  }

  /**
   * Converts HH:MM string to total minutes from midnight.
   */
  static slotToMinutes(slot: string): number {
    const [h, m] = slot.split(':').map(Number);
    return h * 60 + (m || 0);
  }

  /**
   * Returns list of slots whose scheduled time has arrived so far today in IST.
   */
  static getEligibleSlots(timeInMinutes: number): PublishingSlot[] {
    return PUBLISHING_SLOTS_IST.filter((s) => this.slotToMinutes(s) <= timeInMinutes);
  }

  /**
   * Evaluates whether a publishing slot is currently due for execution.
   */
  static evaluateSlotDue(
    nowMs: number = Date.now(),
    publishedToday: number = 0
  ): SlotEvaluationResult {
    const ctx = this.getIstContext(nowMs);
    const eligibleSlots = this.getEligibleSlots(ctx.timeInMinutes);

    // 1. Check if daily cap has been reached
    if (publishedToday >= MAX_DAILY_UPLOADS) {
      return {
        isDue: false,
        reason: 'DAILY_CAP_REACHED',
        currentDueSlot: null,
        nextSlotTime: 'Tomorrow 08:00 IST',
        publishedToday,
        eligibleSlotsCount: eligibleSlots.length,
        maxLimit: MAX_DAILY_UPLOADS,
      };
    }

    // 2. Check if current time is before the very first daily slot (08:00 IST)
    if (eligibleSlots.length === 0) {
      return {
        isDue: false,
        reason: 'BEFORE_FIRST_SLOT',
        currentDueSlot: null,
        nextSlotTime: `${PUBLISHING_SLOTS_IST[0]} IST`,
        publishedToday,
        eligibleSlotsCount: 0,
        maxLimit: MAX_DAILY_UPLOADS,
      };
    }

    // 3. If published count is less than eligible slots, next due slot is ready
    if (publishedToday < eligibleSlots.length) {
      const currentDueSlot = PUBLISHING_SLOTS_IST[publishedToday];
      return {
        isDue: true,
        reason: 'SLOT_DUE',
        currentDueSlot,
        nextSlotTime:
          publishedToday + 1 < MAX_DAILY_UPLOADS
            ? `${PUBLISHING_SLOTS_IST[publishedToday + 1]} IST`
            : 'Tomorrow 08:00 IST',
        publishedToday,
        eligibleSlotsCount: eligibleSlots.length,
        maxLimit: MAX_DAILY_UPLOADS,
      };
    }

    // 4. All slots that have arrived so far have already been published.
    // Waiting for next scheduled slot time.
    const nextSlot =
      publishedToday < MAX_DAILY_UPLOADS
        ? `${PUBLISHING_SLOTS_IST[publishedToday]} IST`
        : 'Tomorrow 08:00 IST';

    return {
      isDue: false,
      reason: 'WAITING_FOR_NEXT_SLOT',
      currentDueSlot: null,
      nextSlotTime: nextSlot,
      publishedToday,
      eligibleSlotsCount: eligibleSlots.length,
      maxLimit: MAX_DAILY_UPLOADS,
    };
  }

  /**
   * Retrieves full scheduling status including quota and next scheduled slot.
   */
  static async getSchedulerStatus(nowMs: number = Date.now()): Promise<{
    istDate: string;
    istTime: string;
    publishedToday: number;
    maxLimit: number;
    isDue: boolean;
    reason: string;
    currentDueSlot: PublishingSlot | null;
    nextSlotTime: string | null;
    slots: {
      slot: PublishingSlot;
      status: 'PUBLISHED' | 'PENDING' | 'WAITING' | 'OVERDUE';
    }[];
  }> {
    const ctx = this.getIstContext(nowMs);
    const quota = await Repository.getDailyPublishingQuota(ctx.istDate);
    const publishedToday = quota?.successful_uploads_count || 0;
    const evalRes = this.evaluateSlotDue(nowMs, publishedToday);

    const slotDetails = PUBLISHING_SLOTS_IST.map((slot, index) => {
      const slotMin = this.slotToMinutes(slot);
      const isPast = slotMin <= ctx.timeInMinutes;

      let status: 'PUBLISHED' | 'PENDING' | 'WAITING' | 'OVERDUE';
      if (index < publishedToday) {
        status = 'PUBLISHED';
      } else if (isPast) {
        status = index === publishedToday ? 'PENDING' : 'OVERDUE';
      } else {
        status = 'WAITING';
      }

      return { slot, status };
    });

    return {
      istDate: ctx.istDate,
      istTime: ctx.istTime,
      publishedToday,
      maxLimit: MAX_DAILY_UPLOADS,
      isDue: evalRes.isDue,
      reason: evalRes.reason,
      currentDueSlot: evalRes.currentDueSlot,
      nextSlotTime: evalRes.nextSlotTime,
      slots: slotDetails,
    };
  }

  /**
   * Core scheduler tick entrypoint invoked by Cloudflare Worker Cron or manual trigger:
   * 1. Checks IST time and daily quota.
   * 2. Evaluates if a publishing slot is due.
   * 3. Acquires atomic execution lock.
   * 4. Optionally syncs Drive folder to FIFO queue.
   * 5. Retrieves next pending video in FIFO order.
   * 6. Dispatches to DriveShortsPipeline.
   * 7. Releases lock and returns execution receipt.
   */
  static async processSchedulerTick(
    options: SchedulerTickOptions = {}
  ): Promise<SchedulerTickResult> {
    const nowMs = options.nowMs ?? Date.now();
    const ctx = this.getIstContext(nowMs);

    // 1. Fetch IST daily quota
    const quota = await Repository.getDailyPublishingQuota(ctx.istDate);
    const publishedToday = quota?.successful_uploads_count || 0;

    // 2. Evaluate slot due
    const slotEval = this.evaluateSlotDue(nowMs, publishedToday);

    if (!slotEval.isDue && !options.forceSlot) {
      if (slotEval.reason === 'DAILY_CAP_REACHED') {
        return {
          status: 'DAILY_CAP_REACHED',
          message: `Daily publishing cap of ${MAX_DAILY_UPLOADS} videos reached for IST date ${ctx.istDate}. Holding queue until next IST day.`,
          istDate: ctx.istDate,
          istTime: ctx.istTime,
          publishedToday,
          maxLimit: MAX_DAILY_UPLOADS,
          nextSlot: slotEval.nextSlotTime,
        };
      }

      return {
        status: 'IDLE',
        message: `No publishing slot due at ${ctx.istTime} IST (${publishedToday}/${MAX_DAILY_UPLOADS} published today). Reason: ${slotEval.reason}. Next slot: ${slotEval.nextSlotTime}.`,
        istDate: ctx.istDate,
        istTime: ctx.istTime,
        publishedToday,
        maxLimit: MAX_DAILY_UPLOADS,
        nextSlot: slotEval.nextSlotTime,
      };
    }

    const assignedSlot = slotEval.currentDueSlot || PUBLISHING_SLOTS_IST[Math.min(publishedToday, 4)];

    // 3. Acquire atomic scheduler execution lock
    const lockAcquired = await Repository.acquireAutomationLock();
    if (!lockAcquired) {
      return {
        status: 'LOCKED',
        message: 'Another scheduler tick or automation sync is currently executing.',
        istDate: ctx.istDate,
        istTime: ctx.istTime,
        slot: assignedSlot,
        publishedToday,
      };
    }

    try {
      // 4. Optionally sync Drive folder if folder ID and token provided or stored
      if (!options.skipDriveSync) {
        try {
          const settings = await Repository.getAutomationSettings();
          const folderId = options.driveFolderId || settings.drive_folder_id;
          let driveToken = options.driveAccessToken;
          if (!driveToken && !options.mock) {
            driveToken = (await getValidDriveAccessToken()) || undefined;
          }

          if (folderId && driveToken) {
            await DriveFifoQueueService.syncDriveFolderToQueue(folderId, driveToken, {
              fetchFn: options.fetchFn,
            });
          }
        } catch (syncErr: any) {
          console.warn('[DriveShortsSchedulerService] Optional Drive folder sync warning:', syncErr.message);
          // Non-blocking: proceed with whatever items are already in FIFO queue
        }
      }

      // 5. Select next pending video in strict FIFO order
      const nextVideo = await DriveFifoQueueService.getNextPendingVideo();
      if (!nextVideo) {
        return {
          status: 'QUEUE_EMPTY',
          message: 'No pending videos in Drive FIFO queue. Upload videos to Google Drive folder to continue.',
          istDate: ctx.istDate,
          istTime: ctx.istTime,
          slot: assignedSlot,
          publishedToday,
          nextSlot: slotEval.nextSlotTime,
        };
      }

      // 6. Dispatch video to publishing pipeline
      const publishRes = await DriveShortsPipeline.publishVideo(nextVideo, {
        driveAccessToken: options.driveAccessToken,
        youtubeAccessToken: options.youtubeAccessToken,
        geminiApiKey: options.geminiApiKey,
        istDate: ctx.istDate,
        slotTimeIst: assignedSlot,
        mock: options.mock,
        mockVideoId: options.mockVideoId,
        fetchFn: options.fetchFn,
      });

      if (!publishRes.success) {
        return {
          status: 'FAILED',
          message: `Publishing failed for ${nextVideo.drive_filename}: ${publishRes.error}`,
          istDate: ctx.istDate,
          istTime: ctx.istTime,
          slot: assignedSlot,
          publishedToday,
          error: publishRes.error,
        };
      }

      const updatedCount = publishRes.quota?.successful_uploads_count ?? (publishedToday + 1);

      return {
        status: 'PUBLISHED',
        message: `Successfully published YouTube Short "${publishRes.title}" (${publishRes.youtubeVideoId}) for ${assignedSlot} IST slot [${updatedCount}/${MAX_DAILY_UPLOADS}].`,
        istDate: ctx.istDate,
        istTime: ctx.istTime,
        slot: assignedSlot,
        publishedToday: updatedCount,
        maxLimit: MAX_DAILY_UPLOADS,
        nextSlot:
          updatedCount < MAX_DAILY_UPLOADS
            ? `${PUBLISHING_SLOTS_IST[updatedCount]} IST`
            : 'Tomorrow 08:00 IST',
        publishedVideo: {
          driveFileId: nextVideo.drive_file_id,
          driveFilename: nextVideo.drive_filename,
          youtubeVideoId: publishRes.youtubeVideoId,
          youtubeVideoUrl: publishRes.youtubeVideoUrl,
          title: publishRes.title,
          caption: publishRes.caption,
        },
      };
    } finally {
      // 7. Ensure execution lock is always released
      await Repository.releaseAutomationLock(true);
    }
  }
}
