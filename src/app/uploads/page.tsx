'use client';

import React, { useEffect, useState, useCallback } from 'react';
import { UploadJob, InstagramAccount } from '@/types';
import { UploadHistoryTable } from '@/components/uploads/UploadHistoryTable';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import {
  PageLoadingSkeleton,
  PageErrorBanner,
  InlineNoticeBanner,
} from '@/components/ui/PageStateCard';
import { History, RefreshCw, CheckCircle2, AlertTriangle, Clock } from 'lucide-react';

export default function UploadsPage() {
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [accounts, setAccounts] = useState<InstagramAccount[]>([]);
  const [isProduction, setIsProduction] = useState(false);
  const [manualPublishEnabled, setManualPublishEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{
    type: 'success' | 'error' | 'warning';
    message: string;
  } | null>(null);

  const fetchData = useCallback(async () => {
    try {
      setRetrying(true);
      const [jobsRes, accRes] = await Promise.all([
        fetchJsonWithTimeout<{
          success: boolean;
          isProduction?: boolean;
          manualPublishEnabled?: boolean;
          jobs?: UploadJob[];
          error?: string;
        }>('/api/uploads'),
        fetchJsonWithTimeout<{ success: boolean; accounts?: InstagramAccount[]; error?: string }>(
          '/api/accounts'
        ),
      ]);

      if (jobsRes.ok && jobsRes.data?.success && jobsRes.data.jobs) {
        setJobs(jobsRes.data.jobs);
        setIsProduction(Boolean(jobsRes.data.isProduction));
        setManualPublishEnabled(Boolean(jobsRes.data.manualPublishEnabled));
        setLoadError(null);
      } else {
        setLoadError(jobsRes.error || jobsRes.data?.error || 'Failed to load upload history.');
      }

      if (accRes.ok && accRes.data?.success && accRes.data.accounts) {
        setAccounts(accRes.data.accounts);
      }
    } finally {
      setLoading(false);
      setRetrying(false);
    }
  }, []);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const completedCount = new Set(
    jobs
      .filter((j) => j.status === 'COMPLETED' && Boolean(j.youtube_video_id?.trim()))
      .map((j) => j.youtube_video_id!.trim())
  ).size;
  const failedCount = jobs.filter(
    (j) => j.status === 'FAILED' || j.status === 'PERMANENTLY_FAILED'
  ).length;
  const waitingAuthCount = jobs.filter(
    (j) => j.status === 'WAITING_FOR_AUTHORIZATION'
  ).length;
  const queuedCount = jobs.filter((j) => j.status === 'RECEIVED').length;
  const inProgressCount = jobs.filter(
    (j) =>
      j.status !== 'COMPLETED' &&
      j.status !== 'FAILED' &&
      j.status !== 'PERMANENTLY_FAILED' &&
      j.status !== 'WAITING_FOR_AUTHORIZATION' &&
      j.status !== 'RECEIVED'
  ).length;

  if (loading) {
    return <PageLoadingSkeleton label="Loading upload history..." />;
  }

  if (loadError && jobs.length === 0) {
    return <PageErrorBanner message={loadError} onRetry={fetchData} retrying={retrying} />;
  }

  return (
    <div className="p-4 sm:p-8 space-y-6 max-w-7xl w-full mx-auto">
      {notice && (
        <InlineNoticeBanner
          type={notice.type}
          message={notice.message}
          onDismiss={() => setNotice(null)}
        />
      )}
      {loadError && (
        <InlineNoticeBanner
          type="warning"
          message={`Refresh warning: ${loadError}`}
          onDismiss={() => setLoadError(null)}
        />
      )}

      {/* Title & Summary */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-4 border-b border-zinc-800">
        <div>
          <div className="flex items-center gap-2.5 mb-1">
            <div className="w-8 h-8 rounded-xl bg-red-500/10 text-red-400 flex items-center justify-center">
              <History className="w-4 h-4" />
            </div>
            <h1 className="text-2xl sm:text-3xl font-extrabold text-white tracking-tight">
              Upload History & Pipeline Queue
            </h1>
          </div>
          <p className="text-xs text-zinc-400">
            Monitor Reel detection, Google Drive backup storage, and YouTube Shorts publishing lifecycle.
          </p>
        </div>

        {/* Quick Stats Pills */}
        <div className="flex flex-wrap items-center gap-2 text-xs shrink-0">
          <button
            type="button"
            onClick={fetchData}
            disabled={retrying}
            className="px-2.5 py-1 rounded-xl bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 font-medium flex items-center gap-1.5 whitespace-nowrap disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${retrying ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <span className="px-2.5 py-1 rounded-xl bg-emerald-500/10 text-emerald-400 border border-emerald-500/20 font-semibold flex items-center gap-1.5 whitespace-nowrap">
            <CheckCircle2 className="w-3.5 h-3.5" />
            <span>{completedCount} Live</span>
          </span>
          {queuedCount > 0 && (
            <span className="px-2.5 py-1 rounded-xl bg-cyan-500/10 text-cyan-300 border border-cyan-500/20 font-semibold flex items-center gap-1.5 whitespace-nowrap">
              <Clock className="w-3.5 h-3.5" />
              <span>{queuedCount} Queued</span>
            </span>
          )}
          {inProgressCount > 0 && (
            <span className="px-2.5 py-1 rounded-xl bg-blue-500/10 text-blue-400 border border-blue-500/20 font-semibold flex items-center gap-1.5 whitespace-nowrap">
              <Clock className="w-3.5 h-3.5" />
              <span>{inProgressCount} Processing</span>
            </span>
          )}
          {waitingAuthCount > 0 && (
            <span className="px-2.5 py-1 rounded-xl bg-amber-500/10 text-amber-300 border border-amber-500/25 font-semibold flex items-center gap-1.5 whitespace-nowrap">
              <AlertTriangle className="w-3.5 h-3.5" />
              <span>{waitingAuthCount} Needs Auth</span>
            </span>
          )}
          {failedCount > 0 && (
            <span className="px-2.5 py-1 rounded-xl bg-rose-500/10 text-rose-400 border border-rose-500/20 font-semibold flex items-center gap-1.5 whitespace-nowrap">
              <AlertTriangle className="w-3.5 h-3.5" />
              <span>{failedCount} Failed</span>
            </span>
          )}
        </div>
      </div>

      {/* Main Table & Filter List */}
      <UploadHistoryTable
        jobs={jobs}
        accounts={accounts}
        isProduction={isProduction}
        manualPublishEnabled={manualPublishEnabled}
        onJobRetried={fetchData}
        onNotice={setNotice}
      />
    </div>
  );
}
