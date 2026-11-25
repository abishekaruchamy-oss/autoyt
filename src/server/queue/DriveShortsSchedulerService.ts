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
import { GlobalDuplicatePreventionService } from '../services/globalDuplicatePreventionService';
import {
  DriveQueueItem,
  DailyPublishingQuota,
  PublishingScheduleSettings,
} from '@/types';

export const PUBLISHING_SLOTS_IST = [
  '08:00',
  '11:00',
  '14:00',
  '17:00',
  '20:00',
] as const;

export const DEFAULT_PUBLISHING_SLOTS = [
  '08:00',
  '11:00',
  '14:00',
  '17:00',
  '20:00',
] as const;
export const DEFAULT_DAILY_UPLOADS = 5;
export const DEFAULT_WEEKLY_TARGET = 35;

export type PublishingSlot = string;

export const MAX_DAILY_UPLOADS = 5;

/**
 * Automatically generates evenly distributed publishing slots based on daily count and minimum interval.
 */
export function generatePublishingSlots(
  count: number,
  startHour: number = 8,
  minIntervalHours: number = 3.0
): string[] {
  if (count <= 0) return [];
  if (count === 1) return ['12:00'];
  if (count === 2) return ['12:00', '18:30'];
  if (count === 5) return ['08:00', '11:00', '14:00', '17:00', '20:00'];

  const slots: string[] = [];
  const startMin = startHour * 60; // default 08:00
  const endMin = 20 * 60; // 20:00
  const span = endMin - startMin;
  const step = Math.floor(span / (count - 1));

  for (let i = 0; i < count; i++) {
    const totalMin = startMin + i * step;
    const h = Math.floor(totalMin / 60);
    const m = totalMin % 60;
    slots.push(`${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`);
  }
  return slots;
}

/**
 * Validates slot list for valid 24h format, chronological ascending order, and minimum interval.
 */
export function validatePublishingSchedule(
  slots: string[],
  minIntervalHours: number = 3.0
): { valid: boolean; error?: string } {
  if (!Array.isArray(slots) || slots.length === 0) {
    return { valid: false, error: 'At least one publishing slot is required.' };
  }

  const minutesList: number[] = [];
  for (const s of slots) {
    if (!/^([01]\d|2[0-3]):([0-5]\d)$/.test(s)) {
      return {
        valid: false,
        error: `Invalid time format: "${s}". Expected HH:MM in 24-hour format.`,
      };
    }
    const [h, m] = s.split(':').map(Number);
    minutesList.push(h * 60 + m);
  }

  for (let i = 1; i < minutesList.length; i++) {
    const diffMin = minutesList[i] - minutesList[i - 1];
    if (diffMin <= 0) {
      return {
        valid: false,
        error: `Slots must be in ascending chronological order without overlapping: ${slots[i - 1]} vs ${slots[i]}.`,
      };
    }
    const diffHours = diffMin / 60;
    if (diffHours < minIntervalHours) {
      return {
        valid: false,
        error: `Interval between ${slots[i - 1]} and ${slots[i]} (${diffHours.toFixed(1)}h) is less than minimum interval (${minIntervalHours}h).`,
      };
    }
  }

  return { valid: true };
}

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
  reason:
    | 'SLOT_DUE'
    | 'WAITING_FOR_NEXT_SLOT'
    | 'DAILY_CAP_REACHED'
    | 'BEFORE_FIRST_SLOT'
    | 'PAUSED';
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
   * Converts UTC epoch milliseconds to context for a given IANA timezone (default: Asia/Kolkata).
   */
  static getTimeContext(nowMs: number = Date.now(), timezone: string = 'Asia/Kolkata'): IstTimeContext {
    let year: number;
    let month: string;
    let day: string;
    let hour: number;
    let minute: number;
    let second: number;

    try {
      const formatter = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });

      const parts = formatter.formatToParts(new Date(nowMs));
      const partObj: Record<string, string> = {};
      for (const p of parts) {
        partObj[p.type] = p.value;
      }
      year = parseInt(partObj.year, 10);
      month = partObj.month;
      day = partObj.day;
      hour = parseInt(partObj.hour, 10) % 24;
      minute = parseInt(partObj.minute, 10);
      second = parseInt(partObj.second, 10);
    } catch {
      // Fallback: standard Asia/Kolkata (+5:30)
      const istOffsetMs = (5 * 60 + 30) * 60 * 1000;
      const istDateObj = new Date(nowMs + istOffsetMs);
      year = istDateObj.getUTCFullYear();
      month = String(istDateObj.getUTCMonth() + 1).padStart(2, '0');
      day = String(istDateObj.getUTCDate()).padStart(2, '0');
      hour = istDateObj.getUTCHours();
      minute = istDateObj.getUTCMinutes();
      second = istDateObj.getUTCSeconds();
    }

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
   * Converts UTC epoch milliseconds to Indian Standard Time (Asia/Kolkata, UTC+5:30) context.
   */
  static getIstContext(nowMs: number = Date.now()): IstTimeContext {
    return this.getTimeContext(nowMs, 'Asia/Kolkata');
  }

  /**
   * Converts HH:MM string to total minutes from midnight.
   */
  static slotToMinutes(slot: string): number {
    const [h, m] = slot.split(':').map(Number);
    return h * 60 + (m || 0);
  }

  /**
   * Returns list of slots whose scheduled time has arrived so far today.
   */
  static getEligibleSlots(
    timeInMinutes: number,
    slots: readonly string[] | string[] = PUBLISHING_SLOTS_IST
  ): string[] {
    return slots.filter((s) => this.slotToMinutes(s) <= timeInMinutes);
  }

  /**
   * Evaluates whether a publishing slot is currently due for execution.
   */
  static evaluateSlotDue(
    nowMs: number = Date.now(),
    publishedToday: number = 0,
    config?: Partial<PublishingScheduleSettings>
  ): SlotEvaluationResult {
    // If explicit config provided, use it; otherwise use default backwards-compatible slots
    const isExplicit = Boolean(config);
    const isEnabled = config?.is_enabled ?? true;
    const dailyTarget = config?.daily_target ?? (isExplicit ? DEFAULT_DAILY_UPLOADS : MAX_DAILY_UPLOADS);
    const slots = config?.slots && config.slots.length > 0 ? config.slots : (isExplicit ? [...DEFAULT_PUBLISHING_SLOTS] : [...PUBLISHING_SLOTS_IST]);
    const timezone = config?.timezone || 'Asia/Kolkata';

    if (!isEnabled) {
      return {
        isDue: false,
        reason: 'PAUSED',
        currentDueSlot: null,
        nextSlotTime: null,
        publishedToday,
        eligibleSlotsCount: 0,
        maxLimit: dailyTarget,
      };
    }

    const ctx = this.getTimeContext(nowMs, timezone);
    const eligibleSlots = this.getEligibleSlots(ctx.timeInMinutes, slots);

    // 1. Check if daily cap has been reached
    if (publishedToday >= dailyTarget) {
      return {
        isDue: false,
        reason: 'DAILY_CAP_REACHED',
        currentDueSlot: null,
        nextSlotTime: `Tomorrow ${slots[0]} (${timezone})`,
        publishedToday,
        eligibleSlotsCount: eligibleSlots.length,
        maxLimit: dailyTarget,
      };
    }

    // 2. Check if current time is before the very first daily slot
    if (eligibleSlots.length === 0) {
      return {
        isDue: false,
        reason: 'BEFORE_FIRST_SLOT',
        currentDueSlot: null,
        nextSlotTime: `${slots[0]} (${timezone})`,
        publishedToday,
        eligibleSlotsCount: 0,
        maxLimit: dailyTarget,
      };
    }

    // 3. If published count is less than eligible slots, next due slot is ready
    if (publishedToday < eligibleSlots.length) {
      const currentDueSlot = slots[publishedToday];
      return {
        isDue: true,
        reason: 'SLOT_DUE',
        currentDueSlot,
        nextSlotTime:
          publishedToday + 1 < dailyTarget
            ? `${slots[publishedToday + 1]} (${timezone})`
            : `Tomorrow ${slots[0]} (${timezone})`,
        publishedToday,
        eligibleSlotsCount: eligibleSlots.length,
        maxLimit: dailyTarget,
      };
    }

    // 4. Waiting for next scheduled slot time
    const nextSlot =
      publishedToday < dailyTarget
        ? `${slots[publishedToday]} (${timezone})`
        : `Tomorrow ${slots[0]} (${timezone})`;

    return {
      isDue: false,
      reason: 'WAITING_FOR_NEXT_SLOT',
      currentDueSlot: null,
      nextSlotTime: nextSlot,
      publishedToday,
      eligibleSlotsCount: eligibleSlots.length,
      maxLimit: dailyTarget,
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
    settings?: PublishingScheduleSettings;
  }> {
    const settings = await Repository.getPublishingScheduleSettings();
    const ctx = this.getTimeContext(nowMs, settings.timezone);
    const quota = await Repository.getDailyPublishingQuota(ctx.istDate);
    const publishedToday = quota?.successful_uploads_count || 0;
    const evalRes = this.evaluateSlotDue(nowMs, publishedToday, settings);

    const slotDetails = (settings.slots as string[]).map((slot: string, index: number) => {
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
      maxLimit: settings.daily_target,
      isDue: evalRes.isDue,
      reason: evalRes.reason,
      currentDueSlot: evalRes.currentDueSlot,
      nextSlotTime: evalRes.nextSlotTime,
      slots: slotDetails,
      settings,
    };
  }

  /**
   * Core scheduler tick entrypoint invoked by Cloudflare Worker Cron or manual trigger:
   * 1. Checks configured timezone date and daily quota.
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
    const config = await Repository.getPublishingScheduleSettings();
    const ctx = this.getTimeContext(nowMs, config.timezone);

    // 1. Fetch daily quota for current date
    const quota = await Repository.getDailyPublishingQuota(ctx.istDate);
    const publishedToday = quota?.successful_uploads_count || 0;

    // Check pause state - strictly enforced: no parameter or override can bypass paused schedule
    if (!config.is_enabled) {
      return {
        status: 'IDLE',
        message: `Publishing schedule is currently PAUSED by operator (${publishedToday}/${config.daily_target} published today).`,
        istDate: ctx.istDate,
        istTime: ctx.istTime,
        publishedToday,
        maxLimit: config.daily_target,
      };
    }

    // 2. Evaluate slot due
    const slotEval = this.evaluateSlotDue(nowMs, publishedToday, config);

    // Hard Daily Cap Check: Under NO circumstances can any parameter (including forceSlot) exceed the daily limit
    if (publishedToday >= config.daily_target || slotEval.reason === 'DAILY_CAP_REACHED') {
      return {
        status: 'DAILY_CAP_REACHED',
        message: `Daily publishing target of ${config.daily_target} videos reached for date ${ctx.istDate}. Holding queue until next day.`,
        istDate: ctx.istDate,
        istTime: ctx.istTime,
        publishedToday,
        maxLimit: config.daily_target,
        nextSlot: slotEval.nextSlotTime,
      };
    }

    if (!slotEval.isDue && !options.forceSlot) {
      return {
        status: 'IDLE',
        message: `No publishing slot due at ${ctx.istTime} (${publishedToday}/${config.daily_target} published today). Reason: ${slotEval.reason}. Next slot: ${slotEval.nextSlotTime}.`,
        istDate: ctx.istDate,
        istTime: ctx.istTime,
        publishedToday,
        maxLimit: config.daily_target,
        nextSlot: slotEval.nextSlotTime,
      };
    }

    const assignedSlot = slotEval.currentDueSlot || (config.slots && config.slots.length > 0 ? config.slots[Math.min(publishedToday, config.slots.length - 1)] : '12:00');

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

      // Record in Global Duplicate Prevention Registry
      if (publishRes.youtubeVideoId) {
        const shortcodeMatch = nextVideo.drive_filename.match(/([A-Za-z0-9_-]{9,25})/);
        if (shortcodeMatch) {
          await GlobalDuplicatePreventionService.recordSuccessfulPublication({
            shortcode: shortcodeMatch[1],
            youtubeVideoId: publishRes.youtubeVideoId,
            youtubeVideoUrl: publishRes.youtubeVideoUrl || `https://youtube.com/shorts/${publishRes.youtubeVideoId}`,
            driveFileId: nextVideo.drive_file_id,
          });
        }
      }

      const nextSlotCalc =
        updatedCount < config.daily_target && config.slots[updatedCount]
          ? `${config.slots[updatedCount]} (${config.timezone})`
          : `Tomorrow ${config.slots[0]} (${config.timezone})`;

      return {
        status: 'PUBLISHED',
        message: `Successfully published YouTube Short "${publishRes.title}" (${publishRes.youtubeVideoId}) for ${assignedSlot} slot [${updatedCount}/${config.daily_target}].`,
        istDate: ctx.istDate,
        istTime: ctx.istTime,
        slot: assignedSlot,
        publishedToday: updatedCount,
        maxLimit: config.daily_target,
        nextSlot: nextSlotCalc,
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
