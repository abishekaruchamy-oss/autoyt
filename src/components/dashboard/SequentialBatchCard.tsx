'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  Clock,
  CheckCircle2,
  AlertCircle,
  Play,
  Pause,
  RefreshCw,
  ExternalLink,
  Layers,
  Film,
  RotateCw,
  AlertTriangle,
} from 'lucide-react';
import { AutomationBatchProgressResponse, AutomationBatch, AutomationBatchItem } from '@/types';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { formatRelativeTime, formatHumanReadableJobError } from '@/lib/utils';

export function SequentialBatchCard() {
  const [data, setData] = useState<AutomationBatchProgressResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionInProgress, setActionInProgress] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetchJsonWithTimeout<AutomationBatchProgressResponse>('/api/scheduler/status');
      if (res.ok && res.data?.success) {
        setData(res.data);
        setErrorMsg(null);
      } else {
        setErrorMsg(res.error || res.data?.error || 'Failed to fetch scheduler batch status');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchStatus();
    const interval = setInterval(fetchStatus, 5000);
    return () => clearInterval(interval);
  }, [fetchStatus]);

  const handleCreateBatch = async () => {
    try {
      setActionInProgress(true);
      setErrorMsg(null);
      const res = await fetchJsonWithTimeout<{ success: boolean; error?: string }>('/api/scheduler/create-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'zackdfilms',
          targetCount: 5,
        }),
      });
      if (res.ok && res.data?.success) {
        await fetchStatus();
      } else {
        setErrorMsg(res.error || res.data?.error || 'Failed to create automation batch');
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setActionInProgress(false);
    }
  };

  const handlePause = async () => {
    if (!data?.batch?.batch_id) return;
    try {
      setActionInProgress(true);
      setErrorMsg(null);
      const res = await fetchJsonWithTimeout<{ success?: boolean; error?: string }>('/api/scheduler/pause', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: data.batch.batch_id }),
      });
      if (!res.ok || res.data?.success === false) {
        setErrorMsg(res.error || res.data?.error || 'Failed to pause scheduler batch.');
        return;
      }
      await fetchStatus();
    } finally {
      setActionInProgress(false);
    }
  };

  const handleResume = async () => {
    if (!data?.batch?.batch_id) return;
    try {
      setActionInProgress(true);
      setErrorMsg(null);
      const res = await fetchJsonWithTimeout<{ success?: boolean; error?: string }>('/api/scheduler/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ batchId: data.batch.batch_id }),
      });
      if (!res.ok || res.data?.success === false) {
        setErrorMsg(res.error || res.data?.error || 'Failed to resume scheduler batch.');
        return;
      }
      await fetchStatus();
    } finally {
      setActionInProgress(false);
    }
  };

  const handleManualTick = async () => {
    try {
      setActionInProgress(true);
      const res = await fetchJsonWithTimeout<{ success: boolean; message?: string; error?: string }>(
        '/api/scheduler/tick',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            batchId: data?.batch?.batch_id,
          }),
        },
        90000
      );
      if (!res.ok || !res.data?.success) {
        setErrorMsg(res.error || res.data?.error || res.data?.message || 'Tick processing warning');
      }
      await fetchStatus();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setActionInProgress(false);
    }
  };

  const batch = data?.batch;
  const items = data?.items || [];
  const remainingSeconds = data?.remainingWaitSeconds ?? 0;

  const getStatusBadge = (status?: string) => {
    switch (status) {
      case 'RUNNING':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-blue-500/10 text-blue-400 border border-blue-500/20">
            <RotateCw className="w-3 h-3 animate-spin" />
            RUNNING
          </span>
        );
      case 'WAITING_INTERVAL':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-amber-500/10 text-amber-400 border border-amber-500/20">
            <Clock className="w-3 h-3 animate-pulse" />
            PACING INTERVAL (180s)
          </span>
        );
      case 'COMPLETED':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
            <CheckCircle2 className="w-3 h-3" />
            COMPLETED
          </span>
        );
      case 'FAILED':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-rose-500/10 text-rose-400 border border-rose-500/20">
            <AlertCircle className="w-3 h-3" />
            FAILED / STOPPED
          </span>
        );
      case 'PAUSED':
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-zinc-700 text-zinc-300">
            <Pause className="w-3 h-3" />
            PAUSED
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold bg-purple-500/10 text-purple-400 border border-purple-500/20">
            PENDING
          </span>
        );
    }
  };

  const getItemBadge = (status: string) => {
    switch (status) {
      case 'COMPLETED':
        return (
          <span className="text-emerald-400 text-xs font-medium inline-flex items-center gap-1">
            <CheckCircle2 className="w-3 h-3" /> Uploaded
          </span>
        );
      case 'RUNNING':
        return (
          <span className="text-blue-400 text-xs font-medium inline-flex items-center gap-1">
            <RotateCw className="w-3 h-3 animate-spin" /> Processing
          </span>
        );
      case 'FAILED':
        return (
          <span className="text-rose-400 text-xs font-medium inline-flex items-center gap-1">
            <AlertCircle className="w-3 h-3" /> Failed
          </span>
        );
      default:
        return <span className="text-zinc-500 text-xs">Pending</span>;
    }
  };

  return (
    <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 sm:p-6 backdrop-blur-sm">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-zinc-800/80">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-purple-500/10 border border-purple-500/20 text-purple-400 flex items-center justify-center shrink-0">
            <Layers className="w-4 h-4" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-base font-bold text-white tracking-tight">
                Sequential 5-Reel Automation Scheduler
              </h2>
              {batch && getStatusBadge(batch.batch_status)}
            </div>
            <p className="text-xs text-zinc-400 mt-0.5">
              Processes 5 Reels from @{batch?.account_username || 'zackdfilms'} newest-first with durable 180s spacing.
            </p>
          </div>
        </div>

        {/* Action Controls */}
        <div className="flex flex-wrap items-center gap-2">
          {batch && (batch.batch_status === 'RUNNING' || batch.batch_status === 'WAITING_INTERVAL' || batch.batch_status === 'PENDING') && (
            <button
              type="button"
              onClick={handlePause}
              disabled={actionInProgress}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 text-xs font-medium transition-colors disabled:opacity-50"
            >
              <Pause className="w-3.5 h-3.5" />
              Pause
            </button>
          )}

          {batch && (batch.batch_status === 'PAUSED' || batch.batch_status === 'FAILED') && (
            <button
              type="button"
              onClick={handleResume}
              disabled={actionInProgress}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600/80 hover:bg-emerald-600 text-white text-xs font-semibold transition-colors disabled:opacity-50"
            >
              <Play className="w-3.5 h-3.5" />
              Resume
            </button>
          )}

          {(!batch || batch.batch_status === 'COMPLETED') && (
            <button
              type="button"
              onClick={handleCreateBatch}
              disabled={actionInProgress}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-xs font-semibold transition-colors disabled:opacity-50 shadow-sm"
            >
              <Film className="w-3.5 h-3.5" />
              Queue 5 Reels
            </button>
          )}

          <button
            type="button"
            onClick={fetchStatus}
            disabled={actionInProgress || loading}
            className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-zinc-800/80 hover:bg-zinc-800 text-zinc-300 text-xs transition-colors disabled:opacity-50"
            title="Refresh Status"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {/* Error / Alert Display */}
      {errorMsg && (
        <div className="mt-4 p-3 rounded-xl bg-rose-500/10 border border-rose-500/20 text-rose-300 text-xs flex items-start gap-2">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {batch?.last_error && (
        <div className="mt-4 p-3 rounded-xl bg-amber-500/10 border border-amber-500/20 text-amber-200 text-xs flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
          <div>
            <span className="font-semibold block text-amber-300">Last Execution Failure</span>
            <span>{batch.last_error}</span>
          </div>
        </div>
      )}

      {/* Progress Metric Summary Cards */}
      {batch ? (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4">
          <div className="p-3 rounded-xl bg-zinc-950/40 border border-zinc-800/70">
            <span className="text-[11px] text-zinc-500 uppercase tracking-wider block font-semibold">
              Completed
            </span>
            <span className="text-xl font-bold text-white mt-0.5 block">
              {batch.completed_count} <span className="text-xs text-zinc-500 font-normal">/ {batch.target_count}</span>
            </span>
          </div>

          <div className="p-3 rounded-xl bg-zinc-950/40 border border-zinc-800/70">
            <span className="text-[11px] text-zinc-500 uppercase tracking-wider block font-semibold">
              Current Reel
            </span>
            <span className="text-sm font-semibold text-zinc-200 mt-1 block truncate">
              {batch.current_reel_shortcode ? (
                <span className="text-blue-400 font-mono">{batch.current_reel_shortcode}</span>
              ) : (
                <span className="text-zinc-500 italic">None (idle)</span>
              )}
            </span>
          </div>

          <div className="p-3 rounded-xl bg-zinc-950/40 border border-zinc-800/70">
            <span className="text-[11px] text-zinc-500 uppercase tracking-wider block font-semibold">
              Next Execution
            </span>
            <span className="text-xs font-semibold text-zinc-200 mt-1 block truncate">
              {batch.batch_status === 'COMPLETED' ? (
                <span className="text-emerald-400">Batch Done</span>
              ) : batch.batch_status === 'FAILED' ? (
                <span className="text-rose-400">Stopped</span>
              ) : remainingSeconds > 0 ? (
                <span className="text-amber-400 font-mono">In {remainingSeconds}s</span>
              ) : batch.next_execution_at ? (
                <span className="text-blue-400">Ready now</span>
              ) : (
                <span className="text-zinc-500">Not scheduled</span>
              )}
            </span>
          </div>

          <div className="p-3 rounded-xl bg-zinc-950/40 border border-zinc-800/70">
            <span className="text-[11px] text-zinc-500 uppercase tracking-wider block font-semibold">
              Batch ID
            </span>
            <span className="text-xs font-mono text-zinc-400 mt-1 block truncate" title={batch.batch_id}>
              {batch.batch_id.slice(0, 16)}...
            </span>
          </div>
        </div>
      ) : (
        <div className="py-8 text-center text-xs text-zinc-500">
          No sequential batch is currently active. Click &quot;Queue 5 Reels&quot; to initialize.
        </div>
      )}

      {/* Ordered Items Table */}
      {items.length > 0 && (
        <div className="mt-5 border border-zinc-800/80 rounded-xl overflow-hidden">
          <div className="px-4 py-2.5 bg-zinc-950/50 border-b border-zinc-800/80 flex items-center justify-between text-xs font-medium text-zinc-400">
            <span>Ordered Batch Reels (Newest to Oldest)</span>
            <span>{items.length} Reels Queued</span>
          </div>

          <div className="divide-y divide-zinc-800/60">
            {items.map((item) => (
              <div
                key={item.id}
                className="px-4 py-3 bg-zinc-900/30 hover:bg-zinc-900/60 transition-colors flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
              >
                <div className="flex items-start gap-3 min-w-0">
                  <span className="w-5 h-5 rounded-full bg-zinc-800 text-zinc-400 flex items-center justify-center text-[10px] font-bold shrink-0 mt-0.5">
                    {item.position}
                  </span>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-white font-medium">{item.shortcode}</span>
                      <a
                        href={item.original_url}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-zinc-500 hover:text-purple-400 transition-colors"
                        title="View Instagram Reel"
                      >
                        <ExternalLink className="w-3 h-3" />
                      </a>
                      {getItemBadge(item.status)}
                    </div>
                    {item.caption && (
                      <p className="text-zinc-400 text-[11px] truncate max-w-md mt-0.5">{item.caption}</p>
                    )}
                    {item.error_details && (
                      <p className="text-rose-400 text-[11px] mt-0.5">
                        {formatHumanReadableJobError(item.error_details).summary}
                      </p>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-3 shrink-0 text-zinc-500 text-[11px] self-end sm:self-auto">
                  {item.youtube_video_id && (
                    <a
                      href={`https://youtube.com/shorts/${item.youtube_video_id}`}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="text-red-400 hover:text-red-300 font-mono inline-flex items-center gap-1 font-medium"
                    >
                      <span>YouTube: {item.youtube_video_id}</span>
                      <ExternalLink className="w-2.5 h-2.5" />
                    </a>
                  )}
                  {item.published_at && (
                    <span title={`Published: ${item.published_at}`}>
                      {formatRelativeTime(item.published_at)}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
