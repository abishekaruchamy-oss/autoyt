import { Repository } from '../db/repository';
import { DriveShortsSchedulerService, PublishingSlot } from '../queue/DriveShortsSchedulerService';
import { AutomationSettings, PublishingScheduleSettings } from '../../types';

export type PublishingSource =
  | 'DRIVE_SCHEDULER'
  | 'OLD_VIDEOS'
  | 'BACKFILL'
  | 'MANUAL_SUBMISSION'
  | 'RETRY'
  | 'BULK_QUEUE'
  | 'SEQUENTIAL_BATCH'
  | 'SYNC_POLLING';

export type PublishingGateBlockCode =
  | 'ALLOWED'
  | 'PAUSED'
  | 'DAILY_CAP_REACHED'
  | 'WEEKLY_CAP_REACHED'
  | 'MIN_INTERVAL_NOT_ELAPSED'
  | 'BEFORE_FIRST_SLOT'
  | 'WAITING_FOR_NEXT_SLOT';

export interface GlobalPublishingGateDecision {
  allowed: boolean;
  code: PublishingGateBlockCode;
  reason: string;
  timezone: string;
  dateStr: string;
  timeStr: string;
  dailyLimit: number;
  publishedToday: number;
  weeklyLimit: number;
  publishedThisWeek: number;
  minIntervalHours: number;
  lastPublishedAt: string | null;
  nextAllowedAt: string | null;
  currentDueSlot: PublishingSlot | null;
  nextSlotTime: string | null;
  schedule: PublishingScheduleSettings;
  automation: AutomationSettings;
}

export interface CombinedPublishingUsage {
  dateStr: string;
  timeStr: string;
  timezone: string;
  publishedToday: number;
  publishedThisWeek: number;
  lastPublishedAt: string | null;
}

/**
 * Single authoritative publishing gatekeeper shared by EVERY YouTube upload path:
 * Drive FIFO Scheduler, Old Videos Manager, Instagram Backfill, Sequential Batch Scheduler,
 * Bulk Queue, Manual Reel Submission, Retry, Automation Sync, and Worker Cron triggers.
 *
 * Enforces:
 * - Global pause switch (`publishing_schedule_settings.is_enabled`)
 * - Combined daily cap (`min(schedule.daily_target, automation.max_uploads_per_day[, override])`, default 2)
 * - Combined weekly cap (`schedule.weekly_target`, default 14 over trailing 7 days)
 * - Cross-pipeline minimum interval (`schedule.min_interval_hours`, default 6.0 hours)
 * - Configured publishing slot windows (`schedule.slots` in `schedule.timezone`, default 12:00 & 18:30 Asia/Kolkata)
 */
export class GlobalPublishingGateService {
  static getTrailingDates(endDateStr: string, days: number = 7): Set<string> {
    const endDate = new Date(`${endDateStr}T00:00:00.000Z`);
    const out = new Set<string>();
    if (Number.isNaN(endDate.getTime())) {
      out.add(endDateStr);
      return out;
    }
    for (let i = 0; i < days; i++) {
      const d = new Date(endDate.getTime() - i * 86_400_000);
      out.add(d.toISOString().slice(0, 10));
    }
    return out;
  }

  /**
   * Computes unified daily/weekly publish counts and most recent upload timestamp across
   * Drive upload records, upload_jobs, daily_publishing_quota, and Instagram backfill tables,
   * deduplicating by youtube_video_id so a single upload recorded in multiple tables counts once.
   */
  static async getCombinedPublishingUsage(options?: {
    nowMs?: number;
    timezone?: string;
    dateStrOverride?: string;
  }): Promise<CombinedPublishingUsage> {
    const nowMs = options?.nowMs ?? Date.now();
    const timezone = options?.timezone || 'Asia/Kolkata';
    const ctx = DriveShortsSchedulerService.getTimeContext(nowMs, timezone);
    const dateStr = options?.dateStrOverride || ctx.istDate;
    const weeklyDates = this.getTrailingDates(dateStr, 7);

    const todayKeys = new Set<string>();
    const weekKeys = new Set<string>();
    let latestMs: number | null = null;

    const considerTimestamp = (iso: string | null | undefined): string | null => {
      if (!iso) return null;
      const ms = new Date(iso).getTime();
      if (Number.isNaN(ms)) return null;
      if (ms <= nowMs && (latestMs === null || ms > latestMs)) {
        latestMs = ms;
      }
      return DriveShortsSchedulerService.getTimeContext(ms, timezone).istDate;
    };

    const quotaRow = await Repository.getDailyPublishingQuota(dateStr);
    const quotaTodayCount = quotaRow?.successful_uploads_count || 0;
    const quotaWeekCount = await Repository.getWeeklyPublishingCount(dateStr);

    // 1. Drive upload records across trailing 7 days
    for (const d of weeklyDates) {
      const recs = await Repository.getDriveUploadRecords(d);
      for (const r of recs) {
        const key = r.youtube_video_id ? `yt:${r.youtube_video_id}` : `drv:${r.id}`;
        weekKeys.add(key);
        if (d === dateStr) todayKeys.add(key);
        considerTimestamp(r.published_at);
      }
    }

    // 2. Fallback check against last Drive upload timestamp (for custom date tests)
    const lastDriveIso = await Repository.getLastDriveUploadTimestamp();
    considerTimestamp(lastDriveIso);

    // 3. Completed upload_jobs (Manual submit, Retry, Bulk queue, Sequential scheduler, Sync)
    const jobs = await Repository.getUploadJobs();
    for (const job of jobs) {
      if (job.status !== 'COMPLETED') continue;
      const jobDate = considerTimestamp(job.completed_at || job.updated_at);
      if (!jobDate) continue;
      const key = job.youtube_video_id ? `yt:${job.youtube_video_id}` : `job:${job.id}`;
      if (weeklyDates.has(jobDate)) weekKeys.add(key);
      if (jobDate === dateStr) todayKeys.add(key);
    }

    // 4. Instagram Backfill completed uploads & daily usage rows (optional table in older schemas)
    const backfillSnapshot = await Repository.getBackfillPublishingStats(dateStr, Array.from(weeklyDates));
    for (const item of backfillSnapshot.completedReels) {
      const reelDate = considerTimestamp(item.processed_at || item.updated_at);
      const effectiveDate = reelDate || dateStr;
      const key = item.youtube_video_id ? `yt:${item.youtube_video_id}` : `bf:${item.id}`;
      if (weeklyDates.has(effectiveDate)) weekKeys.add(key);
      if (effectiveDate === dateStr) todayKeys.add(key);
    }

    // Take max so test-seeded quota rows AND real upload rows across any table are always honored.
    const publishedToday = Math.max(quotaTodayCount, todayKeys.size, backfillSnapshot.todayUsageCount);
    const publishedThisWeek = Math.max(quotaWeekCount, weekKeys.size, backfillSnapshot.weeklyUsageCount);

    return {
      dateStr,
      timeStr: ctx.istTime,
      timezone,
      publishedToday,
      publishedThisWeek,
      lastPublishedAt: latestMs !== null ? new Date(latestMs).toISOString() : null,
    };
  }

  /**
   * Resolves the effective daily limit capped across schedule.daily_target, automation.max_uploads_per_day,
   * and any path-specific cap (such as historical max_historical_per_day).
   */
  static async getEffectiveDailyLimit(maxDailyOverride?: number): Promise<{
    dailyLimit: number;
    schedule: PublishingScheduleSettings;
    automation: AutomationSettings;
  }> {
    const [schedule, automation] = await Promise.all([
      Repository.getPublishingScheduleSettings(),
      Repository.getAutomationSettings(),
    ]);

    const scheduleCap = Math.max(1, Number(schedule.daily_target || 2));
    const automationCap = Math.max(1, Number(automation.max_uploads_per_day || 2));
    let dailyLimit = Math.min(scheduleCap, automationCap);

    if (typeof maxDailyOverride === 'number' && maxDailyOverride > 0) {
      dailyLimit = Math.min(dailyLimit, Math.floor(maxDailyOverride));
    }

    return { dailyLimit, schedule, automation };
  }

  /**
   * Evaluates whether a new YouTube publication is permitted right now under the global schedule.
   */
  static async evaluatePublishGate(options?: {
    nowMs?: number;
    source?: PublishingSource;
    maxDailyOverride?: number;
    dateStrOverride?: string;
  }): Promise<GlobalPublishingGateDecision> {
    const nowMs = options?.nowMs ?? Date.now();
    const { dailyLimit, schedule, automation } = await this.getEffectiveDailyLimit(options?.maxDailyOverride);
    const timezone = schedule.timezone || 'Asia/Kolkata';
    const weeklyLimit = Math.max(dailyLimit, Number(schedule.weekly_target || dailyLimit * 7 || 14));
    const minIntervalHours = Math.max(0, Number(schedule.min_interval_hours ?? 6.0));

    const usage = await this.getCombinedPublishingUsage({
      nowMs,
      timezone,
      dateStrOverride: options?.dateStrOverride,
    });

    const effectiveSchedule: PublishingScheduleSettings = {
      ...schedule,
      daily_target: dailyLimit,
      weekly_target: weeklyLimit,
      min_interval_hours: minIntervalHours,
      timezone,
    };

    const slotEval = DriveShortsSchedulerService.evaluateSlotDue(nowMs, usage.publishedToday, effectiveSchedule);

    // 1. Global Pause Gate
    if (!effectiveSchedule.is_enabled) {
      return {
        allowed: false,
        code: 'PAUSED',
        reason: `Publishing schedule is currently paused (is_enabled = 0). Held (${usage.publishedToday}/${dailyLimit} published today).`,
        timezone,
        dateStr: usage.dateStr,
        timeStr: usage.timeStr,
        dailyLimit,
        publishedToday: usage.publishedToday,
        weeklyLimit,
        publishedThisWeek: usage.publishedThisWeek,
        minIntervalHours,
        lastPublishedAt: usage.lastPublishedAt,
        nextAllowedAt: null,
        currentDueSlot: null,
        nextSlotTime: slotEval.nextSlotTime,
        schedule: effectiveSchedule,
        automation,
      };
    }

    // 2. Daily Limit Gate
    if (usage.publishedToday >= dailyLimit || slotEval.reason === 'DAILY_CAP_REACHED') {
      return {
        allowed: false,
        code: 'DAILY_CAP_REACHED',
        reason: `Daily publishing limit reached (${usage.publishedToday}/${dailyLimit} for ${usage.dateStr} ${timezone}). Next slot: ${slotEval.nextSlotTime}.`,
        timezone,
        dateStr: usage.dateStr,
        timeStr: usage.timeStr,
        dailyLimit,
        publishedToday: usage.publishedToday,
        weeklyLimit,
        publishedThisWeek: usage.publishedThisWeek,
        minIntervalHours,
        lastPublishedAt: usage.lastPublishedAt,
        nextAllowedAt: null,
        currentDueSlot: null,
        nextSlotTime: slotEval.nextSlotTime,
        schedule: effectiveSchedule,
        automation,
      };
    }

    // 3. Weekly Limit Gate
    if (usage.publishedThisWeek >= weeklyLimit) {
      return {
        allowed: false,
        code: 'WEEKLY_CAP_REACHED',
        reason: `Weekly publishing limit reached (${usage.publishedThisWeek}/${weeklyLimit} over trailing 7 days). Holding until weekly quota opens.`,
        timezone,
        dateStr: usage.dateStr,
        timeStr: usage.timeStr,
        dailyLimit,
        publishedToday: usage.publishedToday,
        weeklyLimit,
        publishedThisWeek: usage.publishedThisWeek,
        minIntervalHours,
        lastPublishedAt: usage.lastPublishedAt,
        nextAllowedAt: null,
        currentDueSlot: null,
        nextSlotTime: slotEval.nextSlotTime,
        schedule: effectiveSchedule,
        automation,
      };
    }

    // 4. Approved Slot Window Gate (e.g. 12:00 & 18:30 Asia/Kolkata)
    if (!slotEval.isDue) {
      const code: PublishingGateBlockCode =
        slotEval.reason === 'BEFORE_FIRST_SLOT' ? 'BEFORE_FIRST_SLOT' : 'WAITING_FOR_NEXT_SLOT';
      return {
        allowed: false,
        code,
        reason: `No publishing slot due at ${usage.timeStr} (${timezone}). Reason: ${slotEval.reason}. Next slot: ${slotEval.nextSlotTime}.`,
        timezone,
        dateStr: usage.dateStr,
        timeStr: usage.timeStr,
        dailyLimit,
        publishedToday: usage.publishedToday,
        weeklyLimit,
        publishedThisWeek: usage.publishedThisWeek,
        minIntervalHours,
        lastPublishedAt: usage.lastPublishedAt,
        nextAllowedAt: null,
        currentDueSlot: null,
        nextSlotTime: slotEval.nextSlotTime,
        schedule: effectiveSchedule,
        automation,
      };
    }

    // 5. Cross-Pipeline Minimum Interval Gate (when a slot is due)
    if (minIntervalHours > 0 && usage.lastPublishedAt) {
      const lastMs = new Date(usage.lastPublishedAt).getTime();
      const elapsedMs = nowMs - lastMs;
      const requiredMs = minIntervalHours * 3_600_000;
      if (!Number.isNaN(lastMs) && elapsedMs >= 0 && elapsedMs < requiredMs) {
        const remainingMins = Math.ceil((requiredMs - elapsedMs) / 60_000);
        return {
          allowed: false,
          code: 'MIN_INTERVAL_NOT_ELAPSED',
          reason: `Minimum publishing interval (${minIntervalHours}h) has not elapsed since last upload (${remainingMins} minute(s) remaining).`,
          timezone,
          dateStr: usage.dateStr,
          timeStr: usage.timeStr,
          dailyLimit,
          publishedToday: usage.publishedToday,
          weeklyLimit,
          publishedThisWeek: usage.publishedThisWeek,
          minIntervalHours,
          lastPublishedAt: usage.lastPublishedAt,
          nextAllowedAt: new Date(lastMs + requiredMs).toISOString(),
          currentDueSlot: null,
          nextSlotTime: slotEval.nextSlotTime,
          schedule: effectiveSchedule,
          automation,
        };
      }
    }

    return {
      allowed: true,
      code: 'ALLOWED',
      reason: `Publishing permitted for slot ${slotEval.currentDueSlot || 'DUE'} (${usage.publishedToday}/${dailyLimit} today, ${usage.publishedThisWeek}/${weeklyLimit} week).`,
      timezone,
      dateStr: usage.dateStr,
      timeStr: usage.timeStr,
      dailyLimit,
      publishedToday: usage.publishedToday,
      weeklyLimit,
      publishedThisWeek: usage.publishedThisWeek,
      minIntervalHours,
      lastPublishedAt: usage.lastPublishedAt,
      nextAllowedAt: null,
      currentDueSlot: slotEval.currentDueSlot,
      nextSlotTime: slotEval.nextSlotTime,
      schedule: effectiveSchedule,
      automation,
    };
  }

  /**
   * Synchronizes confirmed non-Drive-pipeline YouTube uploads into the shared daily_publishing_quota table.
   */
  static async recordConfirmedGlobalPublish(options?: {
    nowMs?: number;
    dateStrOverride?: string;
    dailyLimit?: number;
  }): Promise<void> {
    const nowMs = options?.nowMs ?? Date.now();
    const { dailyLimit, schedule } = await this.getEffectiveDailyLimit();
    const timezone = schedule.timezone || 'Asia/Kolkata';
    const ctx = DriveShortsSchedulerService.getTimeContext(nowMs, timezone);
    const dateStr = options?.dateStrOverride || ctx.istDate;
    await Repository.incrementDailyPublishingQuota(dateStr, options?.dailyLimit ?? dailyLimit);
  }
}
