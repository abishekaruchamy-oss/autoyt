'use client';

import React, { useState, useEffect, useCallback, useRef, Suspense } from 'react';
import {
  Film,
  Calendar,
  Play,
  Pause,
  RotateCcw,
  CheckCircle2,
  AlertTriangle,
  Clock,
  HardDrive,
  UploadCloud,
  RefreshCw,
  Sliders,
  DollarSign,
  ArrowRight,
  ShieldCheck,
} from 'lucide-react';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { formatApifyUsd } from '@/lib/utils';
import {
  OldVideosDashboardSummary,
  OldVideosPublishingSettings,
  HistoricalBackfillCursor,
  InstagramSource,
} from '@/types';

function OldVideosContent() {
  const [summary, setSummary] = useState<OldVideosDashboardSummary | null>(null);
  const [publishingSchedule, setPublishingSchedule] = useState<{
    dailyTarget: number;
    slots: string[];
    timezone: string;
  } | null>(null);
  const [apifyBudget, setApifyBudget] = useState<{
    monthlySpentUsd: number;
    hardMonthlyCeilingUsd: number;
  } | null>(null);
  const [sources, setSources] = useState<InstagramSource[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState<string>('');
  const [cursor, setCursor] = useState<HistoricalBackfillCursor | null>(null);
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [activePollingRunId, setActivePollingRunId] = useState<string | null>(null);
  const [scrapeElapsedSecs, setScrapeElapsedSecs] = useState(0);
  const [statusMessage, setStatusMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const isMountedRef = useRef(true);
  const pollLoopIdRef = useRef(0);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      pollLoopIdRef.current += 1;
    };
  }, []);

  // Editable Form Settings
  const [isPublishingEnabled, setIsPublishingEnabled] = useState(false);
  const [strategy, setStrategy] = useState<'OLDEST_FIRST' | 'NEWEST_FIRST' | 'MIXED_RATIO'>('OLDEST_FIRST');
  const [maxPerDay, setMaxPerDay] = useState(2);
  const [dateStart, setDateStart] = useState('');
  const [dateEnd, setDateEnd] = useState('');
  const [filterStatus, setFilterStatus] = useState<string>('ALL');

  const fetchData = useCallback(async () => {
    try {
      setLoading(true);
      const [sumRes, srcRes] = await Promise.all([
        fetchJsonWithTimeout<{
          success: boolean;
          summary?: OldVideosDashboardSummary;
          publishingSchedule?: { dailyTarget: number; slots: string[]; timezone: string };
          apifyBudget?: { monthlySpentUsd: number; hardMonthlyCeilingUsd: number };
          error?: string;
        }>('/api/old-videos/summary'),
        fetchJsonWithTimeout<{ success: boolean; sources?: InstagramSource[]; error?: string }>(
          '/api/sources/instagram'
        ),
      ]);

      if (sumRes.ok && sumRes.data?.summary) {
        setSummary(sumRes.data.summary);
        if (sumRes.data.publishingSchedule) {
          setPublishingSchedule(sumRes.data.publishingSchedule);
        }
        if (sumRes.data.apifyBudget) {
          setApifyBudget(sumRes.data.apifyBudget);
        }
        const s = sumRes.data.summary.settings;
        setIsPublishingEnabled(s.is_historical_publishing_enabled);
        setStrategy(s.publishing_strategy);
        setMaxPerDay(s.max_historical_per_day);
        setDateStart(s.date_range_start || '');
        setDateEnd(s.date_range_end || '');
      } else {
        setStatusMessage({
          type: 'error',
          text: sumRes.error || sumRes.data?.error || 'Failed to load Old Videos summary.',
        });
      }

      if (srcRes.ok && srcRes.data?.sources && srcRes.data.sources.length > 0) {
        setSources(srcRes.data.sources);
        if (!selectedSourceId) {
          setSelectedSourceId(srcRes.data.sources[0].id);
        }
      } else if (!srcRes.ok) {
        setStatusMessage({
          type: 'error',
          text: srcRes.error || srcRes.data?.error || 'Failed to load Instagram sources.',
        });
      }
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err?.message || 'Failed to load Old Videos dashboard.',
      });
    } finally {
      setLoading(false);
    }
  }, [selectedSourceId]);

  const fetchCursor = useCallback(async (sourceId: string) => {
    if (!sourceId) return;
    try {
      const res = await fetchJsonWithTimeout<{ success: boolean; cursor?: HistoricalBackfillCursor }>(
        `/api/sources/instagram/${sourceId}/backfill`
      );
      if (res.ok && res.data?.cursor) {
        setCursor(res.data.cursor);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  useEffect(() => {
    if (selectedSourceId) {
      fetchCursor(selectedSourceId);
    }
  }, [selectedSourceId, fetchCursor]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setActionLoading('save_settings');
      setStatusMessage(null);
      const res = await fetchJsonWithTimeout<{ success: boolean; error?: string }>('/api/old-videos/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_historical_publishing_enabled: isPublishingEnabled,
          publishing_strategy: strategy,
          max_historical_per_day: maxPerDay,
          date_range_start: dateStart || null,
          date_range_end: dateEnd || null,
        }),
      });

      if (res.ok && res.data?.success) {
        setStatusMessage({ type: 'success', text: 'Old videos publishing settings saved.' });
        await fetchData();
      } else {
        setStatusMessage({ type: 'error', text: res.error || res.data?.error || 'Failed to save settings' });
      }
    } finally {
      setActionLoading(null);
    }
  };

  const pollUntilComplete = useCallback(
    async (sourceId: string, runId: string, startedAtIso?: string | null) => {
      const loopToken = ++pollLoopIdRef.current;
      const startMs = startedAtIso ? Math.max(0, Date.parse(startedAtIso) || Date.now()) : Date.now();
      setActivePollingRunId(runId);
      setActionLoading('run_batch');
      setScrapeElapsedSecs(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));

      const pollDeadlineMs = Date.now() + 90_000;
      const elapsedTimer = setInterval(() => {
        if (!isMountedRef.current || pollLoopIdRef.current !== loopToken) return;
        setScrapeElapsedSecs(Math.max(0, Math.floor((Date.now() - startMs) / 1000)));
      }, 1000);

      try {
        while (Date.now() < pollDeadlineMs) {
          if (!isMountedRef.current || pollLoopIdRef.current !== loopToken) return;

          const elapsedNow = Math.max(0, Math.floor((Date.now() - startMs) / 1000));
          setScrapeElapsedSecs(elapsedNow);

          const pollRes = await fetchJsonWithTimeout<{
            success: boolean;
            status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'IDLE' | 'PAUSED';
            discoveredCount?: number;
            batchesProcessed?: number;
            cursor?: HistoricalBackfillCursor;
            error?: string;
          }>(
            `/api/sources/instagram/${sourceId}/backfill/poll`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ runId }),
            },
            10000
          );

          if (!isMountedRef.current || pollLoopIdRef.current !== loopToken) return;

          if (pollRes.data?.cursor) {
            setCursor(pollRes.data.cursor);
          }

          if (pollRes.data?.status === 'COMPLETED') {
            setStatusMessage({
              type: 'success',
              text: `Backfill batch finished. ${pollRes.data.discoveredCount || 0} new Reels discovered (Total batches: ${pollRes.data.batchesProcessed ?? 0}).`,
            });
            await Promise.all([fetchCursor(sourceId), fetchData()]);
            return;
          }

          if (pollRes.data?.status === 'FAILED' || pollRes.data?.status === 'PAUSED' || pollRes.data?.status === 'IDLE' || !pollRes.ok) {
            const errMsg = pollRes.error || pollRes.data?.error || 'Historical backfill batch failed.';
            setStatusMessage({ type: 'error', text: errMsg });
            await fetchCursor(sourceId);
            return;
          }

          // Still RUNNING or READY: wait 3.5s cleanly before next lightweight poll
          await new Promise((resolve) => setTimeout(resolve, 3500));
        }

        if (isMountedRef.current && pollLoopIdRef.current === loopToken) {
          setStatusMessage({
            type: 'error',
            text: `Apify run ${runId} is still running after 90s. Refresh later to sync completion without starting a duplicate run.`,
          });
          await fetchCursor(sourceId);
        }
      } finally {
        clearInterval(elapsedTimer);
        if (isMountedRef.current && pollLoopIdRef.current === loopToken) {
          setActivePollingRunId(null);
          setActionLoading((prev) => (prev === 'run_batch' ? null : prev));
        }
      }
    },
    [fetchCursor, fetchData]
  );

  useEffect(() => {
    if (
      selectedSourceId &&
      cursor?.status === 'RUNNING' &&
      cursor.active_run_id &&
      !activePollingRunId &&
      actionLoading !== 'run_batch'
    ) {
      void pollUntilComplete(selectedSourceId, cursor.active_run_id, cursor.started_at);
    }
  }, [selectedSourceId, cursor, activePollingRunId, actionLoading, pollUntilComplete]);

  const handleRunBatch = async () => {
    if (!selectedSourceId || actionLoading === 'run_batch' || activePollingRunId) return;
    try {
      setActionLoading('run_batch');
      setScrapeElapsedSecs(0);
      setStatusMessage(null);
      const startRes = await fetchJsonWithTimeout<{
        success: boolean;
        status?: 'STARTED' | 'PAUSED' | 'FAILED';
        runId?: string;
        startedAt?: string;
        cursor?: HistoricalBackfillCursor;
        error?: string;
      }>(
        `/api/sources/instagram/${selectedSourceId}/backfill`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ batchSize: 50 }),
        },
        10000
      );

      if (startRes.data?.cursor) {
        setCursor(startRes.data.cursor);
      }

      if (startRes.ok && startRes.data?.success && startRes.data.runId) {
        await pollUntilComplete(selectedSourceId, startRes.data.runId, startRes.data.startedAt);
      } else {
        setStatusMessage({
          type: 'error',
          text: startRes.error || startRes.data?.error || 'Failed to start historical backfill batch.',
        });
        await fetchCursor(selectedSourceId);
      }
    } finally {
      if (isMountedRef.current) {
        setActionLoading(null);
      }
    }
  };

  const handlePauseBackfill = async () => {
    if (!selectedSourceId) return;
    try {
      setActionLoading('pause_backfill');
      setStatusMessage(null);
      const res = await fetchJsonWithTimeout<{ success?: boolean; error?: string }>(
        `/api/sources/instagram/${selectedSourceId}/backfill/pause`,
        { method: 'POST' }
      );
      if (res.ok && res.data?.success !== false) {
        setStatusMessage({ type: 'success', text: 'Historical backfill paused.' });
        await fetchCursor(selectedSourceId);
      } else {
        setStatusMessage({ type: 'error', text: res.error || res.data?.error || 'Failed to pause backfill.' });
      }
    } finally {
      setActionLoading(null);
    }
  };

  const handleResumeBackfill = async () => {
    if (!selectedSourceId) return;
    try {
      setActionLoading('resume_backfill');
      setStatusMessage(null);
      const res = await fetchJsonWithTimeout<{ success?: boolean; error?: string }>(
        `/api/sources/instagram/${selectedSourceId}/backfill/resume`,
        { method: 'POST' }
      );
      if (res.ok && res.data?.success !== false) {
        setStatusMessage({ type: 'success', text: 'Historical backfill resumed.' });
        await fetchCursor(selectedSourceId);
      } else {
        setStatusMessage({ type: 'error', text: res.error || res.data?.error || 'Failed to resume backfill.' });
      }
    } finally {
      setActionLoading(null);
    }
  };

  const handleResetBackfill = async () => {
    if (!selectedSourceId || !confirm('Reset historical cursor to start over?')) return;
    try {
      setActionLoading('reset_backfill');
      setStatusMessage(null);
      const res = await fetchJsonWithTimeout<{ success?: boolean; error?: string }>(
        `/api/sources/instagram/${selectedSourceId}/backfill/reset`,
        { method: 'POST' }
      );
      if (res.ok && res.data?.success !== false) {
        setStatusMessage({ type: 'success', text: 'Historical backfill cursor reset.' });
        await fetchCursor(selectedSourceId);
      } else {
        setStatusMessage({ type: 'error', text: res.error || res.data?.error || 'Failed to reset backfill cursor.' });
      }
    } finally {
      setActionLoading(null);
    }
  };

  const handlePublishNext = async () => {
    try {
      setActionLoading('publish_next');
      setStatusMessage(null);
      const res = await fetchJsonWithTimeout<{ success: boolean; shortcode?: string; youtubeVideoId?: string; error?: string }>(
        '/api/old-videos/publish-next',
        { method: 'POST' },
        90000
      );

      if (res.ok && res.data?.success) {
        setStatusMessage({
          type: 'success',
          text: `Reel ${res.data.shortcode} dispatched to YouTube pipeline! Video ID: ${res.data.youtubeVideoId}`,
        });
        await fetchData();
      } else {
        setStatusMessage({ type: 'error', text: res.error || res.data?.error || 'No eligible video ready' });
      }
    } finally {
      setActionLoading(null);
    }
  };

  return (
    <div className="p-4 sm:p-8 space-y-8 max-w-7xl w-full mx-auto pb-24 sm:pb-12">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-white flex items-center gap-2.5">
            <Film className="w-6 h-6 text-rose-500" />
            Old Videos Manager
          </h1>
          <p className="text-xs text-zinc-400 mt-1">
            Independent historical video discovery, persistent cursor tracking, and controlled YouTube Shorts release schedule
          </p>
        </div>

        <button
          onClick={handlePublishNext}
          disabled={actionLoading === 'publish_next'}
          className="px-4 py-2.5 rounded-xl text-xs font-bold bg-rose-600 hover:bg-rose-500 text-white flex items-center justify-center gap-2 transition-all shadow-md shadow-rose-600/30"
        >
          {actionLoading === 'publish_next' ? <RefreshCw className="w-4 h-4 animate-spin" /> : <UploadCloud className="w-4 h-4" />}
          <span>Publish Next Video Now</span>
        </button>
      </div>

      {statusMessage && (
        <div
          className={`px-4 py-3 rounded-2xl text-xs flex items-center gap-2 border ${
            statusMessage.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-400'
              : 'bg-rose-500/10 border-rose-500/20 text-rose-400'
          }`}
        >
          {statusMessage.type === 'success' ? <CheckCircle2 className="w-4 h-4" /> : <AlertTriangle className="w-4 h-4" />}
          <span>{statusMessage.text}</span>
        </div>
      )}

      {/* Metric Cards Row */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-3">
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-zinc-400 block font-semibold">Discovered</span>
          <span className="text-xl font-bold text-white mt-1 block">{summary?.discoveredCount ?? '0'}</span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-amber-400 block font-semibold">Drive Pending</span>
          <span className="text-xl font-bold text-amber-400 mt-1 block">{summary?.archivePendingCount ?? '0'}</span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-cyan-400 block font-semibold">Drive Archived</span>
          <span className="text-xl font-bold text-cyan-400 mt-1 block">{summary?.archivedCount ?? '0'}</span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-emerald-400 block font-semibold">Ready to Pub</span>
          <span className="text-xl font-bold text-emerald-400 mt-1 block">{summary?.readyToPublishCount ?? '0'}</span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-purple-400 block font-semibold">Publishing</span>
          <span className="text-xl font-bold text-purple-400 mt-1 block">{summary?.publishingCount ?? '0'}</span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-rose-400 block font-semibold">Published Live</span>
          <span className="text-xl font-bold text-rose-400 mt-1 block">{summary?.publishedCount ?? '0'}</span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-zinc-400 block font-semibold">Failed/Blocked</span>
          <span className="text-xl font-bold text-zinc-400 mt-1 block">{summary?.failedCount ?? '0'}</span>
        </div>
        <div className="bg-zinc-900/60 border border-zinc-800 p-4 rounded-2xl">
          <span className="text-[10px] text-amber-400 block font-semibold">Backlog</span>
          <span className="text-xl font-bold text-amber-400 mt-1 block">{summary?.remainingBacklogCount ?? '0'}</span>
        </div>
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Left Column: Historical Backfill Cursor & Progress */}
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-3xl p-6 space-y-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-2xl bg-purple-500/10 text-purple-400 flex items-center justify-center">
                <Clock className="w-5 h-5" />
              </div>
              <div>
                <h3 className="text-base font-bold text-white">Historical Scraping & Cursor</h3>
                <span className="text-xs text-zinc-400">Persistent progress across older Reels</span>
              </div>
            </div>

            {cursor && (
              <span
                className={`px-3 py-1 rounded-full text-xs font-bold border ${
                  cursor.status === 'RUNNING'
                    ? 'bg-cyan-500/10 text-cyan-400 border-cyan-500/20'
                    : cursor.status === 'PAUSED'
                    ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                    : cursor.status === 'COMPLETED'
                    ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                    : 'bg-zinc-800 text-zinc-400 border-zinc-700'
                }`}
              >
                {cursor.status}
              </span>
            )}
          </div>

          {/* Profile Selector */}
          <div>
            <label className="block text-xs font-semibold text-zinc-300 mb-1">Target Profile Source</label>
            <select
              value={selectedSourceId}
              onChange={(e) => setSelectedSourceId(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white focus:outline-none focus:border-purple-500"
            >
              {sources.length === 0 && (
                <option value="">-- No Profile Sources Configured --</option>
              )}
              {sources.map((s) => (
                <option key={s.id} value={s.id}>
                  @{s.username} ({s.total_reels_discovered} discovered)
                </option>
              ))}
            </select>
          </div>

          {/* Cursor Telemetry */}
          <div className="bg-zinc-950/60 border border-zinc-800/80 rounded-2xl p-4 space-y-3 text-xs">
            <div className="flex justify-between items-center">
              <span className="text-zinc-400">Oldest Timestamp Reached:</span>
              <span className="font-mono text-zinc-200">
                {cursor?.oldest_timestamp_reached ? new Date(cursor.oldest_timestamp_reached).toLocaleString() : 'Not started'}
              </span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-zinc-400">Total Backfill Discovered:</span>
              <span className="font-bold text-zinc-200">{cursor?.total_discovered_count || 0} Reels</span>
            </div>
            <div className="flex justify-between items-center">
              <span className="text-zinc-400">Batches Processed:</span>
              <span className="text-zinc-200">{cursor?.current_batch_count || 0}</span>
            </div>
            <div className="flex justify-between items-center gap-2">
              <span className="text-zinc-400">Backfill Cost / Account Total:</span>
              <span className="font-semibold text-amber-400 text-right">
                {formatApifyUsd(cursor?.accumulated_cost_usd || 0)} backfill •{' '}
                {formatApifyUsd(apifyBudget?.monthlySpentUsd ?? 0)} / $
                {(apifyBudget?.hardMonthlyCeilingUsd ?? cursor?.max_cost_limit_usd ?? 5.0).toFixed(2)}
              </span>
            </div>
            {(actionLoading === 'run_batch' || activePollingRunId || cursor?.status === 'RUNNING') && (
              <div className="flex items-center justify-between pt-2 border-t border-zinc-800/80 text-[11px] text-cyan-400">
                <span className="flex items-center gap-1.5 font-medium">
                  <RefreshCw className="w-3 h-3 animate-spin" />
                  Scraping older Reels via Apify... (elapsed {scrapeElapsedSecs}s)
                </span>
                {(activePollingRunId || cursor?.active_run_id) && (
                  <span className="font-mono text-zinc-400">
                    Run: {(activePollingRunId || cursor?.active_run_id || '').slice(0, 10)}
                  </span>
                )}
              </div>
            )}

            {cursor?.last_error && (
              <div className="pt-2 border-t border-zinc-800/80 text-[11px] text-amber-400 break-words">
                {cursor.last_error}
              </div>
            )}
          </div>

          {/* Action Buttons */}
          <div className="flex items-center gap-3 pt-2">
            <button
              onClick={handleRunBatch}
              disabled={actionLoading === 'run_batch' || Boolean(activePollingRunId) || cursor?.status === 'PAUSED'}
              className="flex-1 py-2.5 rounded-xl text-xs font-bold bg-purple-600 hover:bg-purple-500 disabled:opacity-60 disabled:cursor-not-allowed text-white flex items-center justify-center gap-2 transition-all shadow-md shadow-purple-600/30"
            >
              {actionLoading === 'run_batch' || activePollingRunId ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  <span>Scraping... ({scrapeElapsedSecs}s)</span>
                </>
              ) : (
                <>
                  <Play className="w-3.5 h-3.5 fill-white" />
                  <span>Scrape Next Batch</span>
                </>
              )}
            </button>

            {cursor?.status === 'PAUSED' ? (
              <button
                onClick={handleResumeBackfill}
                disabled={actionLoading === 'resume_backfill'}
                className="px-4 py-2.5 rounded-xl text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700"
              >
                Resume
              </button>
            ) : (
              <button
                onClick={handlePauseBackfill}
                disabled={actionLoading === 'pause_backfill'}
                className="px-4 py-2.5 rounded-xl text-xs font-semibold bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700"
              >
                Pause
              </button>
            )}

            <button
              type="button"
              onClick={handleResetBackfill}
              disabled={actionLoading === 'reset_backfill' || !selectedSourceId}
              aria-label="Reset Cursor"
              className="p-2.5 rounded-xl text-zinc-400 hover:text-rose-400 bg-zinc-900 border border-zinc-800 disabled:opacity-50"
              title="Reset Cursor"
            >
              <RotateCcw className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Right Column: Historical Publishing Rules */}
        <div className="bg-zinc-900/60 border border-zinc-800 rounded-3xl p-6 space-y-6">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-2xl bg-rose-500/10 text-rose-400 flex items-center justify-center">
              <Sliders className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-white">Publishing Strategy & Quota</h3>
              <span className="text-xs text-zinc-400">Control order and volume into YouTube Shorts</span>
            </div>
          </div>

          <form onSubmit={handleSaveSettings} className="space-y-4">
            {/* Enable/Disable Toggle */}
            <div className="flex items-center justify-between p-3.5 rounded-2xl bg-zinc-950/60 border border-zinc-800/80">
              <div>
                <span className="text-xs font-bold text-white block">Historical Publishing</span>
                <span className="text-[11px] text-zinc-400">
                  When paused, only newly uploaded Reels will be published
                </span>
              </div>
              <input
                type="checkbox"
                aria-label="Enable Historical Publishing"
                checked={isPublishingEnabled}
                onChange={(e) => setIsPublishingEnabled(e.target.checked)}
                className="w-4 h-4 rounded border-zinc-700 bg-zinc-950 accent-rose-600 cursor-pointer focus:ring-0"
              />
            </div>

            {/* Strategy Selection */}
            <div>
              <label className="block text-xs font-semibold text-zinc-300 mb-1">Release Ordering Strategy</label>
              <select
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as any)}
                className="w-full px-3.5 py-2.5 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white focus:outline-none focus:border-rose-500"
              >
                <option value="OLDEST_FIRST">Oldest First (Chronological FIFO Backfill)</option>
                <option value="NEWEST_FIRST">Newest Historical First</option>
                <option value="MIXED_RATIO">Mixed Ratio (Alternate New & Old)</option>
              </select>
            </div>

            {/* Max per day */}
            <div>
              <label className="block text-xs font-semibold text-zinc-300 mb-1">Max Historical Videos Per Day</label>
              <input
                type="number"
                min="1"
                max={Math.max(2, publishingSchedule?.dailyTarget || 2)}
                value={maxPerDay}
                onChange={(e) =>
                  setMaxPerDay(
                    Math.min(
                      Math.max(2, publishingSchedule?.dailyTarget || 2),
                      Math.max(1, parseInt(e.target.value, 10) || 1)
                    )
                  )
                }
                className="w-full px-3.5 py-2.5 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white focus:outline-none focus:border-rose-500"
              />
              <span className="text-[10px] text-zinc-500 mt-1 block">
                Global publishing gate enforces max {publishingSchedule?.dailyTarget ?? 2} Shorts/day across all pipelines (
                {(publishingSchedule?.slots || ['12:00', '18:30']).join(', ')}{' '}
                {publishingSchedule?.timezone === 'Asia/Kolkata' || !publishingSchedule?.timezone
                  ? 'IST'
                  : publishingSchedule.timezone}
                ).
              </span>
            </div>

            {/* Date Range Filters */}
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-zinc-300 mb-1">Start Date (Optional)</label>
                <input
                  type="date"
                  value={dateStart}
                  onChange={(e) => setDateStart(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white focus:outline-none focus:border-rose-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-zinc-300 mb-1">End Date (Optional)</label>
                <input
                  type="date"
                  value={dateEnd}
                  onChange={(e) => setDateEnd(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white focus:outline-none focus:border-rose-500"
                />
              </div>
            </div>

            <button
              type="submit"
              disabled={actionLoading === 'save_settings'}
              className="w-full py-2.5 rounded-xl text-xs font-bold bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 transition-colors flex items-center justify-center gap-2"
            >
              {actionLoading === 'save_settings' && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
              <span>Save Publishing Rules</span>
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}

export default function OldVideosPage() {
  return (
    <Suspense fallback={<div className="p-8 text-center text-xs text-zinc-500">Loading Old Videos Manager...</div>}>
      <OldVideosContent />
    </Suspense>
  );
}
