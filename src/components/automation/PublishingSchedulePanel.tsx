'use client';

import React, { useState, useEffect } from 'react';
import {
  Clock,
  Calendar,
  Play,
  Pause,
  RotateCw,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  Sliders,
  Globe,
  RefreshCw,
  ShieldAlert,
  Lock,
  Rocket,
} from 'lucide-react';
import { PublishingScheduleSettings } from '@/types';
import { authFetch } from '@/lib/clientAuthFetch';
import { formatIstTimestamp } from '@/lib/utils';
import {
  buildScheduleForDailyTarget,
  DAILY_TARGET_PRESETS,
  isCronAlignedSlot,
} from '@/lib/publishingSchedule';

interface PublishingSchedulePanelProps {
  onUpdate?: () => void;
}

interface PublishingSummary {
  scheduled_slots_count: number;
  published_today: number;
  daily_target: number;
  weekly_target: number;
  pending_count: number;
  processing_count: number;
  failed_count: number;
  total_in_queue: number;
  queued_jobs_count?: number;
  active_jobs_count?: number;
  is_enabled: boolean;
  timezone: string;
  min_interval_hours: number;
  next_slot: string | null;
  is_due: boolean;
  due_reason: string;
  slots: { slot: string; status: 'PUBLISHED' | 'PENDING' | 'WAITING' | 'OVERDUE' }[];
}

const COMMON_TIMEZONES = [
  { value: 'Asia/Kolkata', label: 'Asia/Kolkata (IST, UTC+5:30) — Default' },
  { value: 'UTC', label: 'UTC (Coordinated Universal Time)' },
  { value: 'America/New_York', label: 'America/New_York (EST/EDT)' },
  { value: 'America/Los_Angeles', label: 'America/Los_Angeles (PST/PDT)' },
  { value: 'Europe/London', label: 'Europe/London (GMT/BST)' },
  { value: 'Asia/Dubai', label: 'Asia/Dubai (GST, UTC+4)' },
  { value: 'Asia/Singapore', label: 'Asia/Singapore (SGT, UTC+8)' },
];

export function PublishingSchedulePanel({ onUpdate }: PublishingSchedulePanelProps = {}) {
  const [settings, setSettings] = useState<PublishingScheduleSettings | null>(null);
  const [summary, setSummary] = useState<PublishingSummary | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [togglingPause, setTogglingPause] = useState(false);
  const [togglingManual, setTogglingManual] = useState(false);
  const [manualPublishEnabled, setManualPublishEnabled] = useState(false);
  const [manualPublishUpdatedAt, setManualPublishUpdatedAt] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; message: string } | null>(
    null
  );

  // Form state
  const [dailyTarget, setDailyTarget] = useState(2);
  const [timezone, setTimezone] = useState('Asia/Kolkata');
  const [minInterval, setMinInterval] = useState(6.0);
  const [slots, setSlots] = useState<string[]>(['12:00', '18:30']);

  const loadData = async () => {
    try {
      setLoading(true);
      const res = await authFetch('/api/publishing/settings');
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success && data.settings) {
        setSettings(data.settings);
        setSummary(data.summary);
        setDailyTarget(data.settings.daily_target);
        setTimezone(data.settings.timezone);
        setMinInterval(data.settings.min_interval_hours);
        setSlots(data.settings.slots);
        setManualPublishEnabled(Boolean(data.manual_publishing?.is_enabled));
        setManualPublishUpdatedAt(data.manual_publishing?.updated_at ?? null);
      } else {
        setFeedback({
          type: 'error',
          message: data?.error || `Failed to load publishing settings (HTTP ${res.status}).`,
        });
      }
    } catch (err: any) {
      console.error('Failed to load publishing settings:', err);
      setFeedback({
        type: 'error',
        message: err?.message || 'Network error while loading publishing settings.',
      });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const applyDailyTargetPreset = (target: number) => {
    setFeedback(null);
    const built = buildScheduleForDailyTarget(target);
    setDailyTarget(built.daily_target);
    setSlots(built.slots);
    setMinInterval(built.min_interval_hours);
  };

  const handleAutoGenerateSlots = () => {
    applyDailyTargetPreset(dailyTarget);
  };

  const handleSlotChange = (index: number, value: string) => {
    const updated = [...slots];
    updated[index] = value;
    setSlots(updated);
  };

  const handleAddSlot = () => {
    if (slots.length >= 24) return;
    const last = slots[slots.length - 1] || '12:00';
    const [h, m] = last.split(':').map(Number);
    const nextH = (h + 3) % 24;
    setSlots([...slots, `${String(nextH).padStart(2, '0')}:${String(m).padStart(2, '0')}`]);
    setDailyTarget(slots.length + 1);
  };

  const handleRemoveSlot = (index: number) => {
    if (slots.length <= 1) return;
    const updated = slots.filter((_, i) => i !== index);
    setSlots(updated);
    setDailyTarget(updated.length);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const res = await authFetch('/api/publishing/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          daily_target: Number(dailyTarget),
          timezone,
          min_interval_hours: Number(minInterval),
          slots,
          weekly_target: Number(dailyTarget) * 7,
        }),
      });
      const data = (await res.json()) as any;
      if (data.success) {
        setFeedback({ type: 'success', message: data.message });
        await loadData();
        onUpdate?.();
      } else {
        setFeedback({ type: 'error', message: data.error || 'Failed to save settings.' });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error saving settings.' });
    } finally {
      setSaving(false);
    }
  };

  const handleTogglePause = async () => {
    if (!settings) return;
    setTogglingPause(true);
    setFeedback(null);
    const endpoint = settings.is_enabled ? '/api/publishing/pause' : '/api/publishing/resume';
    try {
      const res = await authFetch(endpoint, { method: 'POST' });
      const data = (await res.json()) as any;
      if (data.success) {
        setFeedback({ type: 'success', message: data.message });
        await loadData();
        onUpdate?.();
      } else {
        setFeedback({ type: 'error', message: data.error || 'Failed to update schedule status.' });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Error updating schedule status.' });
    } finally {
      setTogglingPause(false);
    }
  };

  const handleRetryFailed = async () => {
    setRetrying(true);
    setFeedback(null);
    try {
      const res = await authFetch('/api/publishing/retry', { method: 'POST' });
      const data = (await res.json()) as any;
      if (data.success) {
        setFeedback({ type: 'success', message: data.message });
        await loadData();
        onUpdate?.();
      } else {
        setFeedback({ type: 'error', message: data.error || 'No failed items to retry.' });
      }
    } catch (err: any) {
      setFeedback({ type: 'error', message: err.message || 'Retry request failed.' });
    } finally {
      setRetrying(false);
    }
  };

  const handleToggleManualAuthorization = async () => {
    setTogglingManual(true);
    setFeedback(null);
    try {
      const res = await authFetch('/api/publishing/manual-authorization', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: !manualPublishEnabled }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success) {
        setManualPublishEnabled(Boolean(data.manual_publish_enabled));
        setManualPublishUpdatedAt(data.updated_at ?? null);
        setFeedback({ type: 'success', message: data.message });
      } else {
        setFeedback({
          type: 'error',
          message: data.error || 'Failed to update manual publishing authorization.',
        });
      }
    } catch (err: any) {
      setFeedback({
        type: 'error',
        message: err?.message || 'Error updating manual publishing authorization.',
      });
    } finally {
      setTogglingManual(false);
    }
  };

  if (loading) {
    return (
      <div className="bg-zinc-900/50 border border-zinc-800 rounded-2xl p-6 flex items-center justify-center min-h-[220px]">
        <div className="flex items-center gap-2.5 text-zinc-400 text-sm">
          <RefreshCw className="w-4 h-4 animate-spin text-rose-500" />
          <span>Loading Publishing Schedule...</span>
        </div>
      </div>
    );
  }

  const isPaused = settings && !settings.is_enabled;

  return (
    <div className="bg-zinc-900/50 border border-zinc-800 rounded-2xl p-6 shadow-xl space-y-6">
      {/* Header with Title & Pause/Resume Status */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-zinc-800">
        <div>
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-rose-500/10 text-rose-400 rounded-xl">
              <Clock className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Publishing Schedule & Quota</h3>
              <p className="text-xs text-zinc-400">
                Configure daily publishing limits, custom slots, and automated pacing.
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <span
            className={`px-3 py-1 rounded-full text-xs font-semibold flex items-center gap-1.5 border ${
              isPaused
                ? 'bg-amber-500/10 border-amber-500/30 text-amber-400'
                : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400'
            }`}
          >
            <span
              className={`w-2 h-2 rounded-full ${
                isPaused ? 'bg-amber-400 animate-pulse' : 'bg-emerald-400 animate-ping'
              }`}
            />
            {isPaused ? 'PAUSED' : 'ACTIVE SCHEDULE'}
          </span>

          <button
            type="button"
            onClick={handleTogglePause}
            disabled={togglingPause}
            className={`px-3 py-1.5 rounded-xl text-xs font-semibold transition flex items-center gap-1.5 border ${
              isPaused
                ? 'bg-emerald-600 hover:bg-emerald-500 text-white border-emerald-500'
                : 'bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border-zinc-700'
            }`}
          >
            {isPaused ? (
              <>
                <Play className="w-3.5 h-3.5 fill-current" /> Resume
              </>
            ) : (
              <>
                <Pause className="w-3.5 h-3.5 fill-current" /> Pause
              </>
            )}
          </button>
        </div>
      </div>

      {/* Live Pipeline Telemetry Cards */}
      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
          <div className="bg-zinc-950/70 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-[11px] text-zinc-400 block font-medium">Daily Target</span>
            <div className="text-lg font-bold text-white mt-1">
              {summary.daily_target}{' '}
              <span className="text-xs font-normal text-zinc-400">Shorts</span>
            </div>
            <span className="text-[10px] text-zinc-500 mt-0.5 block">
              {summary.weekly_target} / week
            </span>
          </div>

          <div className="bg-zinc-950/70 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-[11px] text-zinc-400 block font-medium">Published Today</span>
            <div className="text-lg font-bold text-emerald-400 mt-1">
              {summary.published_today}{' '}
              <span className="text-xs font-normal text-zinc-400">/ {summary.daily_target}</span>
            </div>
            <span className="text-[10px] text-zinc-500 mt-0.5 block">
              {Math.max(0, summary.daily_target - summary.published_today)} slots remaining
            </span>
          </div>

          <div className="bg-zinc-950/70 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-[11px] text-zinc-400 block font-medium">Pending Queue</span>
            <div className="text-lg font-bold text-cyan-400 mt-1">
              {summary.pending_count + (summary.queued_jobs_count ?? 0)}
            </div>
            <span className="text-[10px] text-zinc-500 mt-0.5 block">
              {summary.pending_count} Drive · {summary.queued_jobs_count ?? 0} Queued
            </span>
          </div>

          <div className="bg-zinc-950/70 border border-zinc-800/80 rounded-xl p-3">
            <span className="text-[11px] text-zinc-400 block font-medium">Processing</span>
            <div className="text-lg font-bold text-purple-400 mt-1">
              {summary.processing_count + (summary.active_jobs_count ?? 0)}
            </div>
            <span className="text-[10px] text-zinc-500 mt-0.5 block">Active lease</span>
          </div>

          <div className="bg-zinc-950/70 border border-zinc-800/80 rounded-xl p-3">
            <div className="flex items-center justify-between">
              <span className="text-[11px] text-zinc-400 block font-medium">Failed</span>
              {summary.failed_count > 0 && (
                <button
                  type="button"
                  onClick={handleRetryFailed}
                  disabled={retrying}
                  className="text-[10px] text-rose-400 hover:text-rose-300 underline font-semibold"
                >
                  {retrying ? 'Retrying...' : 'Retry'}
                </button>
              )}
            </div>
            <div
              className={`text-lg font-bold mt-1 ${
                summary.failed_count > 0 ? 'text-rose-400' : 'text-zinc-400'
              }`}
            >
              {summary.failed_count}
            </div>
            <span className="text-[10px] text-zinc-500 mt-0.5 block">Safe retry supported</span>
          </div>
        </div>
      )}

      {/* Independent Manual Immediate Publishing (Publish Now) Authorization */}
      <div className="p-4 rounded-xl bg-zinc-950/80 border border-zinc-800 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Rocket className="w-4 h-4 text-emerald-400" />
            <span className="text-sm font-bold text-white">
              Manual Immediate Publishing (Publish Now) Authorization
            </span>
            <span
              className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold border inline-flex items-center gap-1 ${
                manualPublishEnabled
                  ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                  : 'bg-rose-500/15 text-rose-300 border-rose-500/30'
              }`}
            >
              <Lock className="w-3 h-3" />
              {manualPublishEnabled ? 'AUTHORIZED' : 'LOCKED (OFF)'}
            </span>
          </div>
          <p className="text-xs text-zinc-400">
            Independent server-enforced safety lock for manual Publish Now uploads. Enabling or locking this control never alters Automated Publishing or Publishing Schedule settings.
            {manualPublishUpdatedAt ? ` Last changed: ${formatIstTimestamp(manualPublishUpdatedAt)}` : ''}
          </p>
        </div>

        <button
          type="button"
          onClick={handleToggleManualAuthorization}
          disabled={togglingManual}
          className={`px-3.5 py-2 rounded-xl text-xs font-semibold transition flex items-center gap-1.5 border shrink-0 disabled:opacity-50 ${
            manualPublishEnabled
              ? 'bg-rose-600/20 hover:bg-rose-600/30 text-rose-200 border-rose-500/35'
              : 'bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border-zinc-700'
          }`}
        >
          <Lock className="w-3.5 h-3.5" />
          <span>
            {togglingManual
              ? 'Updating Lock...'
              : manualPublishEnabled
              ? 'Lock Manual Publishing (OFF)'
              : 'Authorize Manual Publishing'}
          </span>
        </button>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl text-xs flex items-center gap-2.5 border ${
            feedback.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-4 h-4 flex-shrink-0 text-emerald-400" />
          ) : (
            <AlertTriangle className="w-4 h-4 flex-shrink-0 text-rose-400" />
          )}
          <span>{feedback.message}</span>
        </div>
      )}

      {/* Main Form */}
      <form onSubmit={handleSave} className="space-y-5">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
          {/* Daily Target */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-zinc-300 flex items-center gap-1.5">
              <Sliders className="w-3.5 h-3.5 text-rose-400" /> Daily Target (Shorts/day)
            </label>
            <div className="flex flex-wrap gap-1.5 pb-1" role="group" aria-label="Daily target quick presets">
              {DAILY_TARGET_PRESETS.map((preset) => {
                const isSelected = Number(dailyTarget) === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => applyDailyTargetPreset(preset)}
                    className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border transition ${
                      isSelected
                        ? 'bg-rose-600 text-white border-rose-500 shadow-sm'
                        : 'bg-zinc-950 hover:bg-zinc-800 text-zinc-300 border-zinc-700'
                    }`}
                  >
                    {preset} / day
                  </button>
                );
              })}
            </div>
            <input
              type="number"
              min={1}
              max={48}
              value={dailyTarget}
              onChange={(e) => {
                const parsed = parseInt(e.target.value, 10);
                if (Number.isFinite(parsed) && parsed >= 1) {
                  applyDailyTargetPreset(Math.min(48, parsed));
                }
              }}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-3.5 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-rose-500/40"
              required
            />
            <span className="text-[11px] text-zinc-500 block">
              Selecting a target auto-adjusts cron-aligned slots and min interval (Weekly: {dailyTarget * 7} Shorts).
            </span>
          </div>

          {/* Timezone */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-zinc-300 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-blue-400" /> Target Timezone
            </label>
            <select
              value={timezone}
              onChange={(e) => setTimezone(e.target.value)}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-3 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-rose-500/40"
            >
              {COMMON_TIMEZONES.map((tz) => (
                <option key={tz.value} value={tz.value}>
                  {tz.label}
                </option>
              ))}
            </select>
            <span className="text-[11px] text-zinc-500 block">
              Boundary resets at 00:00 in selected timezone.
            </span>
          </div>

          {/* Min Interval */}
          <div className="space-y-1.5">
            <label className="text-xs font-semibold text-zinc-300 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-purple-400" /> Minimum Interval (Hours)
            </label>
            <input
              type="number"
              min={0}
              max={24}
              step={0.5}
              value={minInterval}
              onChange={(e) => setMinInterval(parseFloat(e.target.value) || 0)}
              className="w-full bg-zinc-950 border border-zinc-700 rounded-xl px-3.5 py-2.5 text-sm text-white focus:outline-none focus:ring-2 focus:ring-rose-500/40"
              required
            />
            <span className="text-[11px] text-zinc-500 block">
              Minimum {minInterval}h gap enforced between consecutive uploads (2/day default: 6h).
            </span>
          </div>
        </div>

        {/* Dynamic Slot Times Editor */}
        <div className="space-y-3 pt-2">
          <div className="flex items-center justify-between">
            <label className="text-xs font-semibold text-zinc-300 flex items-center gap-1.5">
              <Calendar className="w-3.5 h-3.5 text-emerald-400" /> Configured Publishing Slots (
              {slots.length})
            </label>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleAutoGenerateSlots}
                className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 transition flex items-center gap-1"
              >
                <Sparkles className="w-3.5 h-3.5 text-amber-400" /> Auto-Distribute
              </button>
              <button
                type="button"
                onClick={handleAddSlot}
                className="text-xs font-semibold px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 transition"
              >
                + Add Slot
              </button>
            </div>
          </div>

          {slots.some((s) => !isCronAlignedSlot(s)) && (
            <div className="text-[11px] px-3 py-1.5 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-300">
              Custom time note: Worker cron runs every 30 min (<code className="font-mono">:00</code> /{' '}
              <code className="font-mono">:30</code>), so off-grid slots publish at the next{' '}
              <code className="font-mono">:00</code>/<code className="font-mono">:30</code> tick.
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2.5">
            {slots.map((slot, index) => (
              <div
                key={index}
                className="bg-zinc-950/80 border border-zinc-800 rounded-xl p-2.5 flex items-center justify-between gap-1.5"
              >
                <div className="flex-1">
                  <span className="text-[10px] text-zinc-500 flex items-center justify-between gap-1 font-mono">
                    <span>Slot {index + 1}</span>
                    {!isCronAlignedSlot(slot) && (
                      <span className="text-[9px] text-amber-400">next :00/:30</span>
                    )}
                  </span>
                  <input
                    type="time"
                    value={slot}
                    onChange={(e) => handleSlotChange(index, e.target.value)}
                    className="w-full bg-transparent text-sm text-white font-mono focus:outline-none"
                    required
                  />
                </div>
                {slots.length > 1 && (
                  <button
                    type="button"
                    onClick={() => handleRemoveSlot(index)}
                    aria-label={`Remove slot ${index + 1}`}
                    className="text-zinc-500 hover:text-rose-400 text-xs px-1"
                    title="Remove slot"
                  >
                    ×
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>

        {/* Submit Button */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-3 border-t border-zinc-800/80">
          <span className="text-xs text-zinc-500">
            Automated Publishing runs at these slots; Manual Immediate Publishing (Publish Now) in Dashboard &amp; Upload History never alters this schedule.
          </span>
          <button
            type="submit"
            disabled={saving}
            className="px-5 py-2.5 rounded-xl text-sm font-semibold bg-rose-600 hover:bg-rose-500 text-white transition shadow-lg disabled:opacity-60 flex items-center gap-2"
          >
            {saving ? (
              <>
                <RefreshCw className="w-4 h-4 animate-spin" /> Saving...
              </>
            ) : (
              <>Save Publishing Settings</>
            )}
          </button>
        </div>
      </form>
    </div>
  );
}
