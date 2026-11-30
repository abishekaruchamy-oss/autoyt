'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  Clock,
  CheckCircle2,
  AlertCircle,
  Play,
  RefreshCw,
  ExternalLink,
  FolderSync,
  Sparkles,
  Shield,
  Film,
  HardDrive,
  RotateCw,
  Calendar,
  AlertTriangle,
  Info,
} from 'lucide-react';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { formatRelativeTime, formatBytes } from '@/lib/utils';
import { DriveQueueItem, DriveUploadRecord } from '@/types';

interface SchedulerStatusData {
  istDate: string;
  istTime: string;
  publishedToday: number;
  maxLimit: number;
  isDue: boolean;
  reason: string;
  currentDueSlot: string | null;
  nextSlotTime: string | null;
  slots: {
    slot: string;
    status: 'PUBLISHED' | 'PENDING' | 'WAITING' | 'OVERDUE';
  }[];
  settings?: {
    is_enabled?: boolean;
  };
}

interface QueueItemWithAi extends DriveQueueItem {
  ai_metadata?: {
    title: string;
    caption: string;
    ai_model: string;
    status: string;
  } | null;
}

interface ApiResponse {
  success: boolean;
  scheduler: SchedulerStatusData;
  queueStats: {
    total: number;
    pending: number;
    processing: number;
    published: number;
    failed: number;
    skipped: number;
  };
  queue: QueueItemWithAi[];
  recentUploads: DriveUploadRecord[];
  error?: string;
}

export function DriveQueueOverview() {
  const [data, setData] = useState<ApiResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [ticking, setTicking] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetchJsonWithTimeout<ApiResponse>('/api/drive-queue/status');
      if (res.ok && res.data?.success) {
        setData(res.data);
      }
    } catch (err: any) {
      console.error('Failed to load drive queue status:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 10000);
    return () => clearInterval(interval);
  }, [fetchStatus]);

  const handleSyncDrive = async () => {
    try {
      setSyncing(true);
      setMessage(null);
      const res = await fetchJsonWithTimeout<{ success: boolean; result?: any; error?: string }>(
        '/api/drive-queue/sync',
        { method: 'POST' }
      );
      if (res.ok && res.data?.success) {
        setMessage({
          type: 'success',
          text: `Drive synchronized: ${res.data.result?.newlyAdded ?? 0} new video(s) added to FIFO queue.`,
        });
        await fetchStatus();
      } else {
        setMessage({
          type: 'error',
          text: res.error || res.data?.error || 'Failed to sync Google Drive folder.',
        });
      }
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setSyncing(false);
    }
  };

  const handleTriggerTick = async () => {
    try {
      setTicking(true);
      setMessage(null);
      const res = await fetchJsonWithTimeout<{ success: boolean; result?: any; error?: string }>(
        '/api/drive-queue/tick',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
        90000
      );
      if (res.ok && res.data?.success) {
        setMessage({
          type: 'success',
          text: res.data.result?.message || 'Scheduler tick executed successfully.',
        });
        await fetchStatus();
      } else {
        setMessage({
          type: 'error',
          text: res.error || res.data?.error || 'Scheduler tick failed.',
        });
      }
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message });
    } finally {
      setTicking(false);
    }
  };

  const handleRetryItem = async (driveFileId: string) => {
    try {
      setRetryingId(driveFileId);
      const res = await fetchJsonWithTimeout<{ success: boolean; error?: string }>(
        '/api/drive-queue/retry',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ driveFileId }),
        }
      );
      if (res.ok && res.data?.success) {
        await fetchStatus();
      } else {
        setMessage({
          type: 'error',
          text: res.error || res.data?.error || 'Failed to retry queue item.',
        });
      }
    } catch (err: any) {
      setMessage({ type: 'error', text: err.message || 'Failed to retry queue item.' });
    } finally {
      setRetryingId(null);
    }
  };

  if (loading && !data) {
    return (
      <div className="p-6 rounded-2xl bg-zinc-900/60 border border-zinc-800 animate-pulse">
        <div className="h-6 w-1/3 bg-zinc-800 rounded mb-4" />
        <div className="h-20 bg-zinc-800/50 rounded-xl" />
      </div>
    );
  }

  const scheduler = data?.scheduler;
  const queueStats = data?.queueStats;
  const queue = data?.queue || [];
  const recentUploads = data?.recentUploads || [];
  const publishedCount = scheduler?.publishedToday ?? 0;
  const maxLimit = Math.max(1, scheduler?.maxLimit ?? 2);
  const remainingSlots = Math.max(0, maxLimit - publishedCount);
  const slotCount = scheduler?.slots?.length || maxLimit;
  const progressPercent = Math.min(100, Math.round((publishedCount / maxLimit) * 100));

  return (
    <div className="space-y-6">
      {/* Main Container Card */}
      <div className="p-6 rounded-2xl bg-zinc-900/70 border border-zinc-800 shadow-xl backdrop-blur-md">
        {/* Top Header & Overview */}
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 pb-6 border-b border-zinc-800">
          <div>
            <div className="flex items-center gap-2.5">
              <span className="p-2 rounded-xl bg-cyan-500/10 text-cyan-400 border border-cyan-500/20">
                <HardDrive className="w-5 h-5" />
              </span>
              <div>
                <h2 className="text-lg font-bold text-white flex items-center gap-2">
                  Google Drive → YouTube Shorts Automation
                  <span className="px-2 py-0.5 text-[10px] font-semibold tracking-wide uppercase rounded-full bg-cyan-950 text-cyan-300 border border-cyan-800">
                    IST FIFO Scheduler
                  </span>
                </h2>
                <p className="text-xs text-zinc-400 mt-0.5">
                  Cloud-native in-memory streaming (0 bytes to SSD). Automatic Gemini multimodal video analysis.
                </p>
              </div>
            </div>
          </div>

          {/* Action Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={handleSyncDrive}
              disabled={syncing}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 text-xs font-semibold transition disabled:opacity-50"
            >
              <FolderSync className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
              <span>{syncing ? 'Syncing...' : 'Sync Drive Folder'}</span>
            </button>

            <button
              type="button"
              onClick={handleTriggerTick}
              disabled={ticking}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold transition shadow-lg shadow-cyan-600/20 disabled:opacity-50"
            >
              <Play className={`w-3.5 h-3.5 ${ticking ? 'animate-spin' : ''}`} />
              <span>{ticking ? 'Executing...' : 'Run Slot Tick'}</span>
            </button>

            <button
              type="button"
              onClick={fetchStatus}
              className="p-1.5 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-zinc-400 hover:text-white border border-zinc-700 transition"
              title="Refresh Queue Status"
            >
              <RefreshCw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Status Message Banner */}
        {message && (
          <div
            className={`mt-4 p-3 rounded-xl border text-xs flex items-center justify-between ${
              message.type === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/20 text-rose-300'
            }`}
          >
            <span>{message.text}</span>
            <button
              type="button"
              onClick={() => setMessage(null)}
              className="text-zinc-400 hover:text-white text-xs font-bold px-1"
            >
              ✕
            </button>
          </div>
        )}

        {/* Quota Progress & Next Slot Card */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-6">
          {/* 1. Daily Quota */}
          <div className="p-4 rounded-xl bg-zinc-950/60 border border-zinc-800/80">
            <div className="flex items-center justify-between text-xs text-zinc-400 mb-2">
              <span className="font-medium flex items-center gap-1.5">
                <Calendar className="w-3.5 h-3.5 text-cyan-400" />
                Daily IST Quota ({scheduler?.istDate})
              </span>
              <span className="font-bold text-white">
                {publishedCount} / {maxLimit} Shorts
              </span>
            </div>
            <div className="w-full bg-zinc-800 rounded-full h-2 overflow-hidden mb-2">
              <div
                className={`h-2 rounded-full transition-all duration-500 ${
                  publishedCount >= maxLimit ? 'bg-amber-400' : 'bg-cyan-500'
                }`}
                style={{ width: `${progressPercent}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] text-zinc-500">
              <span>{remainingSlots} slots remaining today</span>
              <span
                className={`font-semibold ${
                  scheduler?.reason === 'PAUSED' || scheduler?.settings?.is_enabled === false
                    ? 'text-amber-400'
                    : publishedCount >= maxLimit
                    ? 'text-amber-400'
                    : 'text-emerald-400'
                }`}
              >
                {scheduler?.reason === 'PAUSED' || scheduler?.settings?.is_enabled === false
                  ? 'Paused'
                  : publishedCount >= maxLimit
                  ? 'Daily Cap Reached'
                  : 'Active'}
              </span>
            </div>
          </div>

          {/* 2. Next Slot */}
          <div className="p-4 rounded-xl bg-zinc-950/60 border border-zinc-800/80">
            <div className="text-xs text-zinc-400 mb-1 flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-cyan-400" />
              <span>Next Publishing Slot</span>
            </div>
            <div className="text-lg font-bold text-white mt-1">
              {scheduler?.reason === 'PAUSED' || scheduler?.settings?.is_enabled === false
                ? 'Paused (Schedule Disabled)'
                : scheduler?.nextSlotTime || '12:00 IST'}
            </div>
            <div className="text-[11px] text-zinc-500 mt-1">
              Current IST time: <span className="text-zinc-300 font-medium">{scheduler?.istTime || '--:--'}</span>
            </div>
          </div>

          {/* 3. Queue Health */}
          <div className="p-4 rounded-xl bg-zinc-950/60 border border-zinc-800/80">
            <div className="text-xs text-zinc-400 mb-2 flex items-center gap-1.5">
              <Film className="w-3.5 h-3.5 text-cyan-400" />
              <span>FIFO Queue Summary</span>
            </div>
            <div className="flex items-center gap-4 text-xs">
              <div>
                <span className="text-zinc-500 block text-[10px]">PENDING</span>
                <span className="text-white font-bold text-base">{queueStats?.pending ?? 0}</span>
              </div>
              <div className="h-6 w-px bg-zinc-800" />
              <div>
                <span className="text-zinc-500 block text-[10px]">PUBLISHED</span>
                <span className="text-emerald-400 font-bold text-base">
                  {queueStats?.published ?? 0}
                </span>
              </div>
              <div className="h-6 w-px bg-zinc-800" />
              <div>
                <span className="text-zinc-500 block text-[10px]">FAILED</span>
                <span className="text-rose-400 font-bold text-base">{queueStats?.failed ?? 0}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Daily Slots Timeline Grid */}
        <div className="mt-6">
          <div className="text-xs font-semibold text-zinc-400 uppercase tracking-wider mb-3">
            Today’s {slotCount} Distributed IST Slots
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
            {scheduler?.slots?.map((slotItem, index) => {
              const isPaused = scheduler?.reason === 'PAUSED' || scheduler?.settings?.is_enabled === false;
              const isCurrent = !isPaused && scheduler.currentDueSlot === slotItem.slot;
              const displayStatus =
                isPaused && slotItem.status !== 'PUBLISHED' ? 'PAUSED' : slotItem.status;
              let badgeColor = 'bg-zinc-900 border-zinc-800 text-zinc-500';

              if (displayStatus === 'PUBLISHED') {
                badgeColor = 'bg-emerald-500/10 border-emerald-500/30 text-emerald-400';
              } else if (displayStatus === 'PAUSED') {
                badgeColor = 'bg-zinc-900/90 border-zinc-700/80 text-zinc-400';
              } else if (displayStatus === 'PENDING' || isCurrent) {
                badgeColor = 'bg-cyan-500/10 border-cyan-500/40 text-cyan-300 ring-1 ring-cyan-500/20';
              } else if (displayStatus === 'OVERDUE') {
                badgeColor = 'bg-amber-500/10 border-amber-500/30 text-amber-400';
              }

              return (
                <div
                  key={slotItem.slot}
                  className={`p-3 rounded-xl border flex flex-col justify-between transition ${badgeColor}`}
                >
                  <div className="flex items-center justify-between text-[11px] mb-1 font-mono font-medium">
                    <span>Slot {index + 1}</span>
                    {displayStatus === 'PUBLISHED' && (
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                    )}
                    {displayStatus === 'PENDING' && (
                      <span className="w-2 h-2 rounded-full bg-cyan-400 animate-ping" />
                    )}
                  </div>
                  <div className="text-sm font-bold">{slotItem.slot} IST</div>
                  <div className="text-[10px] mt-1 uppercase tracking-wider opacity-80">
                    {displayStatus}
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {/* FIFO Drive Video Queue Table */}
        <div className="mt-8">
          <div className="flex items-center justify-between mb-3">
            <h3 className="text-sm font-bold text-white flex items-center gap-2">
              Drive FIFO Queue
              <span className="text-xs font-normal text-zinc-400">
                (Oldest Drive creation time first)
              </span>
            </h3>
            <span className="text-xs text-zinc-500">
              {queue.length} video{queue.length === 1 ? '' : 's'} tracked
            </span>
          </div>

          {queue.length === 0 ? (
            <div className="p-8 rounded-xl bg-zinc-950/40 border border-zinc-800/60 text-center">
              <FolderSync className="w-8 h-8 text-zinc-600 mx-auto mb-2" />
              <p className="text-sm text-zinc-400 font-medium">Drive queue is currently empty</p>
              <p className="text-xs text-zinc-500 mt-1">
                Upload MP4 videos to your Google Drive folder and click &quot;Sync Drive Folder&quot; above.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto rounded-xl border border-zinc-800/80 bg-zinc-950/50">
              <table className="w-full text-left text-xs text-zinc-300">
                <thead className="bg-zinc-900/80 text-[11px] uppercase tracking-wider text-zinc-400 border-b border-zinc-800">
                  <tr>
                    <th className="py-2.5 px-3 font-semibold">Pos</th>
                    <th className="py-2.5 px-3 font-semibold">Drive Video File</th>
                    <th className="py-2.5 px-3 font-semibold">Created Time</th>
                    <th className="py-2.5 px-3 font-semibold">AI Generated Title</th>
                    <th className="py-2.5 px-3 font-semibold">Status</th>
                    <th className="py-2.5 px-3 font-semibold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60">
                  {queue.map((item) => (
                    <tr key={item.id} className="hover:bg-zinc-900/40 transition">
                      <td className="py-3 px-3 font-mono font-bold text-zinc-400">
                        #{item.position}
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-medium text-white truncate max-w-xs" title={item.drive_filename}>
                          {item.drive_filename}
                        </div>
                        <div className="text-[10px] text-zinc-500 font-mono">
                          {formatBytes(item.size_bytes)} • ID: {item.drive_file_id.slice(0, 12)}...
                        </div>
                      </td>
                      <td className="py-3 px-3 text-zinc-400 whitespace-nowrap">
                        {formatRelativeTime(item.drive_created_time)}
                      </td>
                      <td className="py-3 px-3">
                        {item.ai_metadata ? (
                          <div>
                            <div className="text-zinc-200 font-medium truncate max-w-sm" title={item.ai_metadata.title}>
                              {item.ai_metadata.title}
                            </div>
                            <div className="text-[10px] text-zinc-500 flex items-center gap-1 mt-0.5">
                              <Sparkles className="w-3 h-3 text-cyan-400" />
                              <span>{item.ai_metadata.ai_model}</span>
                            </div>
                          </div>
                        ) : (
                          <span className="text-[11px] text-zinc-500 italic">
                            Auto-generates on slot tick
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <span
                          className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                            item.queue_status === 'PUBLISHED'
                              ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/20'
                              : item.queue_status === 'PROCESSING'
                              ? 'bg-cyan-500/10 text-cyan-300 border border-cyan-500/20 animate-pulse'
                              : item.queue_status === 'FAILED'
                              ? 'bg-rose-500/10 text-rose-400 border border-rose-500/20'
                              : 'bg-zinc-800 text-zinc-400 border border-zinc-700'
                          }`}
                        >
                          {item.queue_status}
                          {item.retry_count > 0 && ` (${item.retry_count}/${item.max_retries})`}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-right whitespace-nowrap">
                        {item.queue_status === 'FAILED' ? (
                          <button
                            type="button"
                            onClick={() => handleRetryItem(item.drive_file_id)}
                            disabled={retryingId === item.drive_file_id}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-zinc-800 hover:bg-zinc-700 text-zinc-300 text-[11px] font-medium transition"
                          >
                            <RotateCw
                              className={`w-3 h-3 ${
                                retryingId === item.drive_file_id ? 'animate-spin' : ''
                              }`}
                            />
                            <span>Retry</span>
                          </button>
                        ) : (
                          <span className="text-zinc-600 text-[11px]">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Publication History (Receipts) */}
        {recentUploads.length > 0 && (
          <div className="mt-8 pt-6 border-t border-zinc-800">
            <h3 className="text-sm font-bold text-white mb-3 flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400" />
              Published Shorts Receipts Today ({recentUploads.length})
            </h3>
            <div className="space-y-2">
              {recentUploads.map((rec) => (
                <div
                  key={rec.id}
                  className="p-3 rounded-xl bg-zinc-950/40 border border-zinc-800/80 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                >
                  <div className="flex items-center gap-3">
                    <span className="px-2 py-0.5 rounded bg-zinc-800 font-mono text-[11px] text-zinc-300">
                      {rec.slot_time_ist || 'Scheduled'} IST
                    </span>
                    <span className="font-semibold text-white">
                      Video ID: {rec.youtube_video_id}
                    </span>
                    <span className="px-2 py-0.5 rounded-full text-[10px] font-medium bg-purple-500/10 text-purple-300 border border-purple-500/20">
                      {rec.privacy_status.toUpperCase()}
                    </span>
                  </div>
                  <div className="flex items-center gap-3 text-zinc-400">
                    <span>{formatRelativeTime(rec.published_at)}</span>
                    <a
                      href={rec.youtube_video_url}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-cyan-400 hover:text-cyan-300 font-medium"
                    >
                      <span>View on YouTube</span>
                      <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
