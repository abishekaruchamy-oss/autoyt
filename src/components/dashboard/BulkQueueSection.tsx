'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import Link from 'next/link';
import {
  ListOrdered,
  UploadCloud,
  CheckCircle2,
  AlertCircle,
  Clock,
  RefreshCw,
  ExternalLink,
  Pause,
  Play,
  Trash2,
  AlertTriangle,
  Film,
  HardDrive,
  ShieldCheck,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { YouTubeIcon } from '@/components/ui/Icons';
import {
  BulkQueueStatusResponse,
  BulkQueueItem,
  BulkBatch,
  BulkValidationResult,
  OperatorRightsDeclaration,
} from '@/types';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { formatRelativeTime, formatHumanReadableJobError } from '@/lib/utils';

export function BulkQueueSection() {
  const [rawUrlsText, setRawUrlsText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [queueData, setQueueData] = useState<BulkQueueStatusResponse | null>(null);
  const [loadingStatus, setLoadingStatus] = useState(true);
  const [statusError, setStatusError] = useState<string | null>(null);

  const [rightsActive, setRightsActive] = useState<boolean>(false);
  const [batchConfirmedRights, setBatchConfirmedRights] = useState<boolean>(false);
  const [activatingRights, setActivatingRights] = useState(false);

  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  const [showValidationDetails, setShowValidationDetails] = useState(false);
  const [isProcessingStep, setIsProcessingStep] = useState(false);
  const [autoRunnerEnabled, setAutoRunnerEnabled] = useState(true);

  // Client-side instant live validation
  const clientValidation = useMemo(() => {
    if (!rawUrlsText.trim()) {
      return {
        totalLines: 0,
        valid: [] as Array<{ line: number; shortcode: string; url: string }>,
        invalid: [] as Array<{ line: number; raw: string; reason: string }>,
        duplicates: [] as Array<{ line: number; shortcode: string }>,
      };
    }

    const lines = rawUrlsText.split('\n');
    const valid: Array<{ line: number; shortcode: string; url: string }> = [];
    const invalid: Array<{ line: number; raw: string; reason: string }> = [];
    const duplicates: Array<{ line: number; shortcode: string }> = [];
    const seen = new Set<string>();

    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      const lineNum = index + 1;
      let shortcode: string | null = null;

      const match = trimmed.match(/(?:reel|reels|p|tv)\/([A-Za-z0-9_-]{9,25})/i);
      if (match && match[1]) {
        shortcode = match[1];
      } else if (/^[A-Za-z0-9_-]{9,25}$/.test(trimmed)) {
        shortcode = trimmed;
      }

      if (!shortcode) {
        invalid.push({
          line: lineNum,
          raw: trimmed,
          reason: 'Not a valid Instagram Reel URL format',
        });
      } else if (seen.has(shortcode)) {
        duplicates.push({ line: lineNum, shortcode });
      } else {
        seen.add(shortcode);
        valid.push({
          line: lineNum,
          shortcode,
          url: `https://www.instagram.com/reel/${shortcode}/`,
        });
      }
    });

    return {
      totalLines: lines.length,
      valid,
      invalid,
      duplicates,
    };
  }, [rawUrlsText]);

  // Fetch rights declaration
  const fetchRightsDeclaration = useCallback(async () => {
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        isActive?: boolean;
      }>('/api/rights-declaration');
      if (res.ok && res.data?.success) {
        setRightsActive(Boolean(res.data.isActive));
      }
    } catch {
      // ignore
    }
  }, []);

  // Fetch queue status
  const fetchQueueStatus = useCallback(async () => {
    try {
      const res = await fetchJsonWithTimeout<BulkQueueStatusResponse>('/api/reels/bulk/status');
      if (res.ok && res.data?.success) {
        setQueueData(res.data);
        setStatusError(null);
      } else {
        setStatusError(res.error || res.data?.error || 'Failed to fetch queue status.');
      }
    } finally {
      setLoadingStatus(false);
    }
  }, []);

  useEffect(() => {
    fetchRightsDeclaration();
    fetchQueueStatus();
  }, [fetchRightsDeclaration, fetchQueueStatus]);

  // Handle standing rights activation
  const handleActivateRights = async () => {
    setActivatingRights(true);
    setFeedback(null);
    try {
      const res = await fetchJsonWithTimeout<{ success: boolean; isActive?: boolean; error?: string }>(
        '/api/rights-declaration',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            operatorIdentity: 'operator-admin',
            policyVersion: '1.0.0',
            status: 'ACTIVE',
          }),
        }
      );
      if (res.ok && res.data?.success) {
        setRightsActive(true);
        setFeedback({
          type: 'success',
          message: 'Standing content-rights declaration recorded. Explicit per-Reel/batch confirmation is still required on submission.',
        });
      } else {
        setFeedback({
          type: 'error',
          message: res.error || res.data?.error || 'Failed to activate content-rights declaration.',
        });
      }
    } finally {
      setActivatingRights(false);
    }
  };

  // Handle batch submission
  const handleSubmitBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);

    if (clientValidation.valid.length === 0) {
      setFeedback({
        type: 'error',
        message: 'No valid Instagram Reel URLs found. Please check your inputs.',
      });
      return;
    }

    if (!batchConfirmedRights) {
      setFeedback({
        type: 'error',
        message: 'Confirm the per-batch Reels rights checkbox below before submitting the queue.',
      });
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        message?: string;
        error?: string;
        batch?: BulkBatch;
      }>('/api/reels/bulk/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rawUrlsText,
          batchName: `Batch of ${clientValidation.valid.length} Reels (${new Date().toLocaleTimeString()})`,
          confirmedRights: true,
          rightsEvidence: `Operator explicit per-batch confirmation for ${clientValidation.valid.length} URL(s)`,
          rightsOperatorIdentity: 'operator-admin',
        }),
      });

      if (res.ok && res.data?.success) {
        setFeedback({
          type: 'success',
          message:
            res.data.message ||
            `Successfully queued ${clientValidation.valid.length} Reels for sequential processing.`,
        });
        setRawUrlsText('');
        await fetchQueueStatus();
      } else {
        setFeedback({
          type: 'error',
          message: res.error || res.data?.error || 'Failed to submit queue batch.',
        });
      }
    } finally {
      setSubmitting(false);
    }
  };

  // Handle Process Next Step
  const handleProcessNext = useCallback(async () => {
    if (isProcessingStep) return;
    setIsProcessingStep(true);
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        processed: boolean;
        status: string;
        message?: string;
      }>('/api/reels/bulk/process-next', {
        method: 'POST',
      });
      await fetchQueueStatus();
      return res.data;
    } finally {
      setIsProcessingStep(false);
    }
  }, [isProcessingStep, fetchQueueStatus]);

  // Handle Pause
  const handlePauseQueue = async () => {
    try {
      const res = await fetchJsonWithTimeout<{ success?: boolean; error?: string }>('/api/reels/bulk/pause', { method: 'POST' });
      if (!res.ok || res.data?.success === false) {
        setFeedback({ type: 'error', message: res.error || res.data?.error || 'Failed to pause bulk queue.' });
        return;
      }
      await fetchQueueStatus();
      setFeedback({ type: 'info', message: 'Queue paused. Current active upload will finish.' });
    } catch {
      setFeedback({ type: 'error', message: 'Network error pausing bulk queue.' });
    }
  };

  // Handle Resume
  const handleResumeQueue = async () => {
    try {
      const res = await fetchJsonWithTimeout<{ success?: boolean; error?: string }>('/api/reels/bulk/resume', { method: 'POST' });
      if (!res.ok || res.data?.success === false) {
        setFeedback({ type: 'error', message: res.error || res.data?.error || 'Failed to resume bulk queue.' });
        return;
      }
      await fetchQueueStatus();
      setFeedback({ type: 'success', message: 'Queue resumed. Processing next item.' });
    } catch {
      setFeedback({ type: 'error', message: 'Network error resuming bulk queue.' });
    }
  };

  // Handle Cancel Pending
  const handleClearPending = async () => {
    if (!confirm('Cancel all remaining pending items in this batch?')) return;
    try {
      const res = await fetchJsonWithTimeout<{ success: boolean; clearedCount: number }>(
        '/api/reels/bulk/clear',
        { method: 'POST' }
      );
      await fetchQueueStatus();
      setFeedback({
        type: 'info',
        message: `Cancelled ${res.data?.clearedCount ?? 0} pending queue items.`,
      });
    } catch {
      // ignore
    }
  };

  // Autonomous Sequential Runner Loop
  // Polls status and steps through items strictly one-at-a-time when queue is active
  useEffect(() => {
    if (!autoRunnerEnabled) return;

    const interval = setInterval(async () => {
      if (!queueData?.activeBatch) {
        await fetchQueueStatus();
        return;
      }

      const { activeBatch, summary } = queueData;
      if (activeBatch.is_paused) {
        return;
      }

      // If there are waiting or processing items, advance or refresh
      if (summary.waiting > 0 || summary.processing > 0) {
        await fetchQueueStatus();

        // If no worker is actively running, trigger next step
        if (summary.processing === 0 && summary.waiting > 0 && !isProcessingStep) {
          await handleProcessNext();
        }
      }
    }, 3500);

    return () => clearInterval(interval);
  }, [autoRunnerEnabled, queueData, isProcessingStep, fetchQueueStatus, handleProcessNext]);

  const summary = queueData?.summary;
  const items = queueData?.items || [];
  const activeBatch = queueData?.activeBatch;

  return (
    <div className="rounded-2xl bg-zinc-950/80 border border-zinc-800 p-5 sm:p-7 space-y-6 shadow-xl">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-800/80 pb-5">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-gradient-to-tr from-cyan-500 via-blue-600 to-indigo-600 flex items-center justify-center text-white shadow-lg shadow-cyan-500/20">
            <ListOrdered className="w-5 h-5" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h2 className="text-lg sm:text-xl font-bold text-white tracking-tight">
                Bulk Reel Submission & Queue
              </h2>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30">
                Sequential 1-by-1
              </span>
            </div>
            <p className="text-xs text-zinc-400 mt-0.5">
              Submit multiple Instagram Reel URLs once. The engine validates, deduplicates, and processes them strictly in order.
            </p>
          </div>
        </div>

        {/* Global Rights Status Badge */}
        <div className="flex items-center gap-2 text-xs">
          {rightsActive ? (
            <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 font-medium">
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>Rights Declared</span>
            </span>
          ) : (
            <button
              type="button"
              onClick={handleActivateRights}
              disabled={activatingRights}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-500/15 hover:bg-amber-500/25 border border-amber-500/30 text-amber-300 font-semibold transition-colors disabled:opacity-50"
            >
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
              <span>{activatingRights ? 'Activating...' : 'Activate Rights Declaration'}</span>
            </button>
          )}
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs flex items-center justify-between gap-2 ${
            feedback.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
              : feedback.type === 'error'
              ? 'bg-rose-500/10 border-rose-500/20 text-rose-300'
              : 'bg-blue-500/10 border-blue-500/20 text-blue-300'
          }`}
        >
          <span>{feedback.message}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-zinc-400 hover:text-white text-xs font-bold"
          >
            ✕
          </button>
        </div>
      )}

      {/* Form Section */}
      <form onSubmit={handleSubmitBatch} className="space-y-4">
        <div>
          <label className="block text-xs font-semibold text-zinc-300 mb-1.5">
            Instagram Reel URLs <span className="text-zinc-500 font-normal">(One URL per line)</span>
          </label>
          <textarea
            value={rawUrlsText}
            onChange={(e) => setRawUrlsText(e.target.value)}
            rows={5}
            placeholder={`https://www.instagram.com/reel/Df22NkrBxal/\nhttps://www.instagram.com/reel/Dfp-R-Ox_FY/\nhttps://www.instagram.com/reels/Df3EBmDTk48/`}
            className="w-full px-3.5 py-3 rounded-xl bg-zinc-900/90 border border-zinc-800 text-zinc-200 placeholder-zinc-600 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-cyan-500/50 focus:border-cyan-500 transition-all resize-y"
          />
        </div>

        {/* Live Validation Indicator */}
        {clientValidation.totalLines > 0 && (
          <div className="p-3 rounded-xl bg-zinc-900 border border-zinc-800 text-xs space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-semibold text-zinc-300">Live Validation:</span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-400 font-medium">
                  <CheckCircle2 className="w-3 h-3" />
                  {clientValidation.valid.length} Valid
                </span>
                {clientValidation.duplicates.length > 0 && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-400 font-medium">
                    <AlertTriangle className="w-3 h-3" />
                    {clientValidation.duplicates.length} Duplicate(s)
                  </span>
                )}
                {clientValidation.invalid.length > 0 && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/15 text-rose-400 font-medium">
                    <AlertCircle className="w-3 h-3" />
                    {clientValidation.invalid.length} Invalid
                  </span>
                )}
              </div>

              <button
                type="button"
                onClick={() => setShowValidationDetails(!showValidationDetails)}
                className="text-[11px] text-cyan-400 hover:text-cyan-300 inline-flex items-center gap-1"
              >
                <span>{showValidationDetails ? 'Hide Details' : 'Show Details'}</span>
                {showValidationDetails ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
              </button>
            </div>

            {/* Expanded Validation Breakdown */}
            {showValidationDetails && (
              <div className="pt-2 border-t border-zinc-800/80 space-y-2 max-h-48 overflow-y-auto">
                {clientValidation.valid.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-[11px] font-semibold text-emerald-400">Valid Entries:</span>
                    {clientValidation.valid.map((v) => (
                      <div key={v.line} className="text-[11px] font-mono text-zinc-300 flex items-center gap-2">
                        <span className="text-zinc-500">#{v.line}</span>
                        <span className="text-emerald-400 font-semibold">{v.shortcode}</span>
                        <span className="text-zinc-500 truncate">{v.url}</span>
                      </div>
                    ))}
                  </div>
                )}
                {clientValidation.duplicates.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-[11px] font-semibold text-amber-400">Duplicates (Deduplicated):</span>
                    {clientValidation.duplicates.map((d) => (
                      <div key={d.line} className="text-[11px] font-mono text-amber-300 flex items-center gap-2">
                        <span className="text-zinc-500">#{d.line}</span>
                        <span>{d.shortcode}</span>
                      </div>
                    ))}
                  </div>
                )}
                {clientValidation.invalid.length > 0 && (
                  <div className="space-y-1">
                    <span className="text-[11px] font-semibold text-rose-400">Invalid Lines:</span>
                    {clientValidation.invalid.map((inv) => (
                      <div key={inv.line} className="text-[11px] font-mono text-rose-300 flex items-center gap-2">
                        <span className="text-zinc-500">#{inv.line}</span>
                        <span className="truncate">{inv.raw}</span>
                        <span className="text-zinc-500">({inv.reason})</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* Per-Batch Rights Attestation + Submit Button */}
        <label className="flex items-start gap-2.5 text-xs text-zinc-200 p-3 rounded-xl bg-zinc-900/70 border border-zinc-800 cursor-pointer">
          <input
            type="checkbox"
            checked={batchConfirmedRights}
            onChange={(e) => setBatchConfirmedRights(e.target.checked)}
            disabled={submitting}
            className="mt-0.5 rounded border-zinc-600 bg-zinc-900 text-cyan-500 focus:ring-cyan-500/40"
          />
          <span>
            <strong className="text-white">Per-Batch Rights Confirmation:</strong>{' '}
            I confirm I own or hold explicit creator permission for every Reel URL in this batch.
          </span>
        </label>

        <div className="flex items-center justify-between gap-3 pt-1">
          <p className="text-[11px] text-zinc-500">
            {clientValidation.valid.length} Reel(s) will be added to the queue in original order.
          </p>

          <button
            type="submit"
            disabled={submitting || clientValidation.valid.length === 0 || !batchConfirmedRights}
            className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white font-semibold text-xs shadow-lg shadow-cyan-500/20 transition-all disabled:opacity-50 disabled:cursor-not-allowed cursor-pointer"
          >
            <UploadCloud className={`w-4 h-4 ${submitting ? 'animate-bounce' : ''}`} />
            <span>{submitting ? 'Submitting...' : 'Submit to Queue'}</span>
          </button>
        </div>
      </form>

      {/* Queue Progress Summary & Active Queue */}
      {activeBatch && (
        <div className="pt-6 border-t border-zinc-800 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h3 className="text-sm sm:text-base font-bold text-white">Active Queue</h3>
                <span className="text-xs text-zinc-400 font-mono">({activeBatch.name})</span>
                {activeBatch.is_paused ? (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30">
                    PAUSED
                  </span>
                ) : summary?.processing ? (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30 animate-pulse">
                    PROCESSING
                  </span>
                ) : summary?.waiting === 0 ? (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                    ALL FINISHED
                  </span>
                ) : (
                  <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-zinc-800 text-zinc-400">
                    PENDING
                  </span>
                )}
              </div>
              <p className="text-xs text-zinc-400 mt-0.5">
                Processed strictly one-by-one. Each Reel is fully archived and published before the next starts.
              </p>
            </div>

            {/* Queue Controls */}
            <div className="flex flex-wrap items-center gap-2">
              {activeBatch.is_paused ? (
                <button
                  type="button"
                  onClick={handleResumeQueue}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 text-xs font-semibold transition-colors"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Resume</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={handlePauseQueue}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-amber-600/20 hover:bg-amber-600/30 text-amber-300 border border-amber-500/30 text-xs font-semibold transition-colors"
                >
                  <Pause className="w-3.5 h-3.5" />
                  <span>Pause</span>
                </button>
              )}

              <button
                type="button"
                onClick={() => handleProcessNext()}
                disabled={isProcessingStep || activeBatch.is_paused || summary?.waiting === 0}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 text-xs font-medium transition-colors disabled:opacity-40"
                title="Process next pending item immediately"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isProcessingStep ? 'animate-spin text-cyan-400' : ''}`} />
                <span>Process Step</span>
              </button>

              {summary && summary.waiting > 0 && (
                <button
                  type="button"
                  onClick={handleClearPending}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600/15 hover:bg-rose-600/25 text-rose-300 border border-rose-500/30 text-xs font-medium transition-colors"
                  title="Cancel remaining pending items"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Cancel Pending</span>
                </button>
              )}
            </div>
          </div>

          {/* Progress Counters Grid */}
          {summary && (
            <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 text-xs">
              <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800/80">
                <span className="text-zinc-500 block text-[10px] uppercase font-bold">Total</span>
                <span className="text-base font-bold text-white">{summary.totalSubmitted}</span>
              </div>
              <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800/80">
                <span className="text-zinc-500 block text-[10px] uppercase font-bold">Waiting</span>
                <span className="text-base font-bold text-amber-400">{summary.waiting}</span>
              </div>
              <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800/80">
                <span className="text-zinc-500 block text-[10px] uppercase font-bold">Processing</span>
                <span className="text-base font-bold text-cyan-400">{summary.processing}</span>
              </div>
              <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800/80">
                <span className="text-zinc-500 block text-[10px] uppercase font-bold">Completed</span>
                <span className="text-base font-bold text-emerald-400">{summary.completed}</span>
              </div>
              <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800/80">
                <span className="text-zinc-500 block text-[10px] uppercase font-bold">Failed</span>
                <span className="text-base font-bold text-rose-400">{summary.failed}</span>
              </div>
              <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800/80">
                <span className="text-zinc-500 block text-[10px] uppercase font-bold">Skipped</span>
                <span className="text-base font-bold text-zinc-400">{summary.skipped}</span>
              </div>
              <div className="p-2.5 rounded-xl bg-zinc-900 border border-zinc-800/80">
                <span className="text-zinc-500 block text-[10px] uppercase font-bold">Runner</span>
                <span className={`text-xs font-semibold ${autoRunnerEnabled ? 'text-emerald-400' : 'text-zinc-500'}`}>
                  {autoRunnerEnabled ? 'Active (Auto)' : 'Manual'}
                </span>
              </div>
            </div>
          )}

          {/* Ordered Queue Items Table */}
          <div className="border border-zinc-800 rounded-xl overflow-hidden bg-zinc-900/60">
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs text-zinc-300">
                <thead className="bg-zinc-900 border-b border-zinc-800 text-[10px] uppercase text-zinc-400 font-bold">
                  <tr>
                    <th className="py-2.5 px-3 w-12 text-center">#</th>
                    <th className="py-2.5 px-3">Reel Shortcode</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">Job ID</th>
                    <th className="py-2.5 px-3">Result / Output</th>
                    <th className="py-2.5 px-3">Error Details</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-800/60 font-mono text-[11px]">
                  {items.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-6 text-center text-zinc-500 font-sans">
                        No items in this queue batch.
                      </td>
                    </tr>
                  ) : (
                    items.map((item) => {
                      const isProcessing = item.status === 'PROCESSING';
                      const isCompleted = item.status === 'COMPLETED';
                      const isFailed = item.status === 'FAILED';
                      const isPending = item.status === 'PENDING';
                      const isSkipped = item.status === 'SKIPPED';

                      return (
                        <tr
                          key={item.id}
                          className={`hover:bg-zinc-800/30 transition-colors ${
                            isProcessing ? 'bg-cyan-500/5' : ''
                          }`}
                        >
                          {/* Order Position */}
                          <td className="py-3 px-3 text-center font-bold text-zinc-400">
                            {item.position}
                          </td>

                          {/* Shortcode / URL */}
                          <td className="py-3 px-3 font-semibold text-white">
                            <div className="flex items-center gap-2">
                              <Film className="w-3.5 h-3.5 text-zinc-500 shrink-0" />
                              <a
                                href={item.original_url}
                                target="_blank"
                                rel="noreferrer"
                                className="hover:text-cyan-400 hover:underline inline-flex items-center gap-1"
                              >
                                <span>{item.shortcode}</span>
                                <ExternalLink className="w-3 h-3 text-zinc-500" />
                              </a>
                            </div>
                          </td>

                          {/* Status Badge */}
                          <td className="py-3 px-3 font-sans">
                            {isProcessing && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-cyan-500/15 text-cyan-400 border border-cyan-500/30">
                                <RefreshCw className="w-3 h-3 animate-spin" />
                                <span>Processing</span>
                              </span>
                            )}
                            {isCompleted && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/15 text-emerald-400 border border-emerald-500/30">
                                <CheckCircle2 className="w-3 h-3" />
                                <span>Completed</span>
                              </span>
                            )}
                            {isFailed && (
                              (() => {
                                const err = item.error_details || '';
                                if (err.includes('[AGE_RESTRICTED]')) {
                                  return (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-400 border border-amber-500/30">
                                      <AlertCircle className="w-3 h-3" />
                                      <span>Age-Restricted</span>
                                    </span>
                                  );
                                }
                                if (err.includes('[LOGIN_GATED]')) {
                                  return (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                                      <AlertCircle className="w-3 h-3" />
                                      <span>Login-Gated</span>
                                    </span>
                                  );
                                }
                                if (err.includes('[RATE_LIMITED]')) {
                                  return (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-orange-500/15 text-orange-400 border border-orange-500/30">
                                      <AlertCircle className="w-3 h-3" />
                                      <span>Rate-Limited</span>
                                    </span>
                                  );
                                }
                                if (err.includes('[MEDIA_NOT_FOUND]')) {
                                  return (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-800 text-zinc-400 border border-zinc-700">
                                      <AlertCircle className="w-3 h-3" />
                                      <span>Not Found</span>
                                    </span>
                                  );
                                }
                                if (err.includes('[RESOLVER_UNAVAILABLE]')) {
                                  return (
                                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-purple-500/15 text-purple-400 border border-purple-500/30">
                                      <AlertCircle className="w-3 h-3" />
                                      <span>Resolver Paused</span>
                                    </span>
                                  );
                                }
                                return (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-rose-500/15 text-rose-400 border border-rose-500/30">
                                    <AlertCircle className="w-3 h-3" />
                                    <span>Failed</span>
                                  </span>
                                );
                              })()
                            )}
                            {isPending && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-800 text-zinc-400 border border-zinc-700">
                                <Clock className="w-3 h-3" />
                                <span>Pending</span>
                              </span>
                            )}
                            {isSkipped && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-800/60 text-zinc-500 border border-zinc-700/60">
                                <span>Skipped</span>
                              </span>
                            )}
                          </td>

                          {/* Job ID */}
                          <td className="py-3 px-3 text-zinc-400 font-mono text-[10px]">
                            {item.job_id ? (
                              <span title={item.job_id} className="text-zinc-300">
                                {item.job_id.substring(0, 8)}...
                              </span>
                            ) : (
                              <span className="text-zinc-600">—</span>
                            )}
                          </td>

                          {/* Result Summary */}
                          <td className="py-3 px-3 font-sans">
                            {item.job?.youtube_video_id ? (
                              <a
                                href={`https://youtube.com/shorts/${item.job.youtube_video_id}`}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/20 font-medium text-[11px] transition-colors"
                              >
                                <YouTubeIcon className="w-3.5 h-3.5 text-rose-500 shrink-0" />
                                <span>Watch Short</span>
                                <ExternalLink className="w-2.5 h-2.5" />
                              </a>
                            ) : item.result_summary ? (
                              <span className="text-emerald-400 text-[11px] font-medium">
                                {item.result_summary}
                              </span>
                            ) : isProcessing ? (
                              <span className="text-cyan-400 text-[11px]">Executing pipeline...</span>
                            ) : (
                              <span className="text-zinc-600">—</span>
                            )}
                          </td>

                          {/* Error Details */}
                          <td className="py-3 px-3 font-sans text-rose-400 max-w-xs truncate text-[11px]">
                            {item.error_details ? (
                              formatHumanReadableJobError(item.error_details).summary
                            ) : (
                              <span className="text-zinc-600 font-mono">—</span>
                            )}
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
