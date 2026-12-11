import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import {
  DriveShortsSchedulerService,
  validatePublishingSchedule,
} from '@/server/queue/DriveShortsSchedulerService';
import { buildScheduleForDailyTarget } from '@/lib/publishingSchedule';
import { DriveFifoQueueService } from '@/server/queue/DriveFifoQueueService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const [settings, schedulerStatus, queueStats, automation, uploadJobs] = await Promise.all([
      Repository.getPublishingScheduleSettings(),
      DriveShortsSchedulerService.getSchedulerStatus(Date.now()),
      DriveFifoQueueService.getQueueStats(),
      Repository.getAutomationSettings(),
      Repository.getUploadJobs(),
    ]);

    const queuedJobsCount = uploadJobs.filter((j) => j.status === 'RECEIVED').length;
    const activeJobsCount = uploadJobs.filter(
      (j) =>
        j.status !== 'RECEIVED' &&
        j.status !== 'COMPLETED' &&
        j.status !== 'FAILED' &&
        j.status !== 'PERMANENTLY_FAILED' &&
        j.status !== 'WAITING_FOR_AUTHORIZATION'
    ).length;

    // Summary counts for dashboard
    const summary = {
      scheduled_slots_count: settings.slots.length,
      published_today: schedulerStatus.publishedToday,
      daily_target: settings.daily_target,
      weekly_target: settings.weekly_target,
      pending_count: queueStats.pending,
      processing_count: queueStats.processing,
      failed_count: queueStats.failed,
      total_in_queue: queueStats.total,
      queued_jobs_count: queuedJobsCount,
      active_jobs_count: activeJobsCount,
      is_enabled: settings.is_enabled,
      timezone: settings.timezone,
      min_interval_hours: settings.min_interval_hours,
      next_slot: schedulerStatus.nextSlotTime,
      is_due: schedulerStatus.isDue,
      due_reason: schedulerStatus.reason,
      slots: schedulerStatus.slots,
    };

    return NextResponse.json(
      {
        success: true,
        settings,
        summary,
        scheduler: schedulerStatus,
        manual_publishing: {
          is_enabled: Boolean(automation.manual_publish_enabled),
          updated_at: automation.manual_publish_updated_at ?? null,
        },
        automated_publishing_enabled: Boolean(automation.is_enabled),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to fetch publishing settings.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json()) as Record<string, any>;
    const current = await Repository.getPublishingScheduleSettings();

    let dailyTarget = current.daily_target;
    if (typeof body.daily_target === 'number') {
      if (body.daily_target < 1 || body.daily_target > 100) {
        return NextResponse.json(
          { success: false, error: 'Daily publishing target must be between 1 and 100.' },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      dailyTarget = Math.round(body.daily_target);
    }

    const hasExplicitSlots = Array.isArray(body.slots) && body.slots.length > 0;
    const shouldAutoBuild = !hasExplicitSlots && (Boolean(body.auto_generate_slots) || body.daily_target !== undefined);
    const builtSchedule = shouldAutoBuild ? buildScheduleForDailyTarget(dailyTarget) : null;

    const minInterval =
      typeof body.min_interval_hours === 'number' && body.min_interval_hours >= 0
        ? body.min_interval_hours
        : builtSchedule
        ? builtSchedule.min_interval_hours
        : current.min_interval_hours;

    let slots = current.slots;
    if (hasExplicitSlots) {
      slots = body.slots as string[];
    } else if (builtSchedule) {
      slots = builtSchedule.slots;
    }

    // Validate slots count and schedule rules
    if (slots.length !== dailyTarget) {
      return NextResponse.json(
        {
          success: false,
          error: `Number of publishing slots (${slots.length}) must match daily target (${dailyTarget}).`,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const validation = validatePublishingSchedule(slots, minInterval);
    if (!validation.valid) {
      return NextResponse.json(
        { success: false, error: validation.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const weeklyTarget =
      typeof body.weekly_target === 'number' && body.weekly_target > 0
        ? Math.round(body.weekly_target)
        : dailyTarget * 7;

    if (weeklyTarget < dailyTarget) {
      return NextResponse.json(
        { success: false, error: 'Weekly target must be greater than or equal to daily target.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const timezone =
      typeof body.timezone === 'string' && body.timezone.trim()
        ? body.timezone.trim()
        : current.timezone;

    try {
      Intl.DateTimeFormat(undefined, { timeZone: timezone });
    } catch {
      return NextResponse.json(
        { success: false, error: `Invalid IANA timezone: "${timezone}".` },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const isEnabled =
      typeof body.is_enabled === 'boolean' ? body.is_enabled : current.is_enabled;

    const updated = await Repository.updatePublishingScheduleSettings({
      is_enabled: isEnabled,
      daily_target: dailyTarget,
      timezone,
      slots,
      min_interval_hours: minInterval,
      weekly_target: weeklyTarget,
      apply_to_historical:
        typeof body.apply_to_historical === 'boolean'
          ? body.apply_to_historical
          : current.apply_to_historical,
      apply_to_new:
        typeof body.apply_to_new === 'boolean' ? body.apply_to_new : current.apply_to_new,
    });

    const readiness = await Repository.evaluateExecutionReadiness();

    return NextResponse.json(
      {
        success: true,
        message: `Publishing settings saved successfully. Daily target: ${updated.daily_target} Shorts (${updated.slots.join(', ')} ${updated.timezone}).`,
        settings: updated,
        readiness,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to update publishing settings.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
