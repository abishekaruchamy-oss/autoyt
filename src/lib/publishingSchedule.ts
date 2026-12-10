export const DAILY_TARGET_PRESETS = [1, 2, 3, 4] as const;

export interface BuiltPublishingSchedule {
  daily_target: number;
  slots: string[];
  min_interval_hours: number;
  weekly_target: number;
}

const PRESET_SCHEDULES: Record<number, { slots: string[]; min_interval_hours: number }> = {
  1: { slots: ['18:00'], min_interval_hours: 12 },
  2: { slots: ['12:00', '18:30'], min_interval_hours: 6 },
  3: { slots: ['11:00', '16:30', '22:00'], min_interval_hours: 4 },
  4: { slots: ['10:00', '14:00', '18:00', '22:00'], min_interval_hours: 3 },
};

function formatMinutesToSlot(totalMinutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMinutes)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/**
 * Returns true if a slot string (HH:MM) is aligned to the Worker's `star/30` cron cadence (:00 or :30).
 */
export function isCronAlignedSlot(slot: string): boolean {
  return /^([01]\d|2[0-3]):(00|30)$/.test(slot.trim());
}

/**
 * Deterministic, cron-aligned schedule builder for any daily target (`1..4+` Shorts/day).
 * - Presets 1-4 map to explicit Asia/Kolkata `:00` / `:30` slots and minimum intervals.
 * - Targets 5+ distribute evenly across 09:00-22:30 (or 00:00-23:30 if >28) snapped to 30-min cron steps.
 */
export function buildScheduleForDailyTarget(dailyTarget: number): BuiltPublishingSchedule {
  const count = Math.max(1, Math.min(48, Math.round(Number(dailyTarget) || 1)));
  const preset = PRESET_SCHEDULES[count];
  if (preset) {
    return {
      daily_target: count,
      slots: [...preset.slots],
      min_interval_hours: preset.min_interval_hours,
      weekly_target: count * 7,
    };
  }

  // Distribute N slots evenly across 30-minute cron steps.
  const startStep = count <= 28 ? 18 : 0; // 09:00 (18 * 30m) or 00:00
  const endStep = count <= 28 ? 45 : 47; // 22:30 (45 * 30m) or 23:30
  const selectedSteps: number[] = [];

  for (let i = 0; i < count; i++) {
    const ideal = startStep + (i * (endStep - startStep)) / Math.max(1, count - 1);
    let step = Math.round(ideal);
    const minAllowed = selectedSteps.length > 0 ? selectedSteps[selectedSteps.length - 1] + 1 : startStep;
    const remainingSlots = count - 1 - i;
    const maxAllowed = endStep - remainingSlots;
    step = Math.max(minAllowed, Math.min(maxAllowed, step));
    selectedSteps.push(step);
  }

  const slots = selectedSteps.map((step) => formatMinutesToSlot(step * 30));
  let minGapMinutes = 24 * 60;
  for (let i = 1; i < selectedSteps.length; i++) {
    minGapMinutes = Math.min(minGapMinutes, (selectedSteps[i] - selectedSteps[i - 1]) * 30);
  }

  const minIntervalHours = Math.max(count <= 14 ? 1 : 0, Math.floor(minGapMinutes / 60));

  return {
    daily_target: count,
    slots,
    min_interval_hours: minIntervalHours,
    weekly_target: count * 7,
  };
}

/**
 * Resolves the authoritative daily upload limit.
 * When the publishing schedule is enabled, `schedule.daily_target` takes precedence so a stale
 * `automation.max_uploads_per_day` value cannot block scheduled capacity.
 */
export function getEffectiveDailyLimitFromSettings(
  schedule?: { is_enabled?: boolean | null; daily_target?: number | null } | null,
  automation?: { max_uploads_per_day?: number | null } | null
): number {
  const scheduleCap = Number(schedule?.daily_target);
  const automationCap = Number(automation?.max_uploads_per_day);
  const validScheduleCap = Number.isFinite(scheduleCap) && scheduleCap >= 1 ? Math.round(scheduleCap) : 2;
  const validAutomationCap = Number.isFinite(automationCap) && automationCap >= 1 ? Math.round(automationCap) : 2;

  if (schedule?.is_enabled) {
    return validScheduleCap;
  }
  return Number.isFinite(automationCap) && automationCap >= 1 ? validAutomationCap : validScheduleCap;
}
