'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import {
  Film,
  ListOrdered,
  UploadCloud,
  CheckCircle2,
  AlertCircle,
  RefreshCw,
  ExternalLink,
  ShieldCheck,
  HardDrive,
  ChevronRight,
  RotateCcw,
} from 'lucide-react';
import { YouTubeIcon } from '@/components/ui/Icons';
import {
  UploadJob,
  OperatorRightsDeclaration,
  AutomationSettings,
  PublishingVisibility,
  MediaAcquisitionProviderChoice,
} from '@/types';
import { getJobStatusBadge, formatRelativeTime } from '@/lib/utils';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { InlineNoticeBanner } from '@/components/ui/PageStateCard';
import { BulkQueueSection } from '@/components/dashboard/BulkQueueSection';

const PIPELINE_STAGES: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'URL_ACCEPTED', label: 'URL Accepted' },
  { key: 'METADATA_EXTRACTED', label: 'Metadata Extracted' },
  { key: 'MEDIA_RETRIEVED', label: 'Media Retrieved' },
  { key: 'VIDEO_ARCHIVED', label: 'Video Archived' },
  { key: 'READY_FOR_PUBLISHING', label: 'Ready for Publishing' },
];

interface SubmissionStageSummary {
  urlAccepted: boolean;
  metadataExtracted: boolean;
  mediaRetrieved: boolean;
  videoArchived: boolean;
  readyForPublishing: boolean;
  published: boolean;
  currentStage: string;
  requiresManualAction: boolean;
  honestMessage: string;
}

export default function SubmitReelPage() {
  const [submissionMode, setSubmissionMode] = useState<'single' | 'bulk'>('single');
  const [reelUrl, setReelUrl] = useState('');
  const [acquisitionProvider, setAcquisitionProvider] =
    useState<MediaAcquisitionProviderChoice>('AUTO');
  const [directVideoUrl, setDirectVideoUrl] = useState('');
  const [driveFileId, setDriveFileId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [activatingRights, setActivatingRights] = useState(false);

  const [rightsDeclaration, setRightsDeclaration] = useState<OperatorRightsDeclaration | null>(null);
  const [rightsActive, setRightsActive] = useState<boolean>(false);
  const [loadingRights, setLoadingRights] = useState<boolean>(true);
  const [defaultVisibility, setDefaultVisibility] = useState<PublishingVisibility>('private');
  const [driveFolderName, setDriveFolderName] = useState<string>('Instagram Reels Backup');

  const [submissionFeedback, setSubmissionFeedback] = useState<{
    type: 'success' | 'error' | 'info' | 'warning';
    message: string;
    stageSummary?: SubmissionStageSummary | null;
    fallbackTriggered?: boolean;
    provider?: string | null;
    driveFileUrl?: string | null;
    youtubeVideoId?: string | null;
    youtubeVideoUrl?: string | null;
  } | null>(null);

  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const [loadingJobs, setLoadingJobs] = useState(true);
  const [loadJobsError, setLoadJobsError] = useState<string | null>(null);

  // Live client-side shortcode extraction matching backend MediaResolver strict host validation
  const extractedShortcode = useMemo(() => {
    const trimmed = reelUrl.trim();
    if (!trimmed) return null;
    if (
      /^[A-Za-z0-9_-]{9,25}$/.test(trimmed) &&
      !/^[a-z]+(?:-[a-z]+)+$/.test(trimmed)
    ) {
      return trimmed;
    }
    try {
      const parsed = new URL(trimmed.includes('://') ? trimmed : `https://${trimmed}`);
      if ((parsed.protocol !== 'https:' && parsed.protocol !== 'http:') || parsed.username || parsed.password) {
        return null;
      }
      const host = parsed.hostname.toLowerCase();
      const isPermittedIgHost =
        host === 'instagram.com' ||
        host === 'www.instagram.com' ||
        host === 'm.instagram.com' ||
        host === 'l.instagram.com' ||
        host === 'instagr.am' ||
        host === 'www.instagr.am' ||
        host.endsWith('.instagram.com');
      if (!isPermittedIgHost) {
        return null;
      }
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length >= 2 && ['reel', 'reels', 'p', 'tv'].includes(segments[0].toLowerCase())) {
        const code = segments[1];
        if (/^[A-Za-z0-9_-]{9,25}$/.test(code)) {
          return code;
        }
      }
    } catch {
      return null;
    }
    return null;
  }, [reelUrl]);

  const fetchAutomationDefaults = useCallback(async () => {
    const res = await fetchJsonWithTimeout<{
      success: boolean;
      automation?: AutomationSettings;
    }>('/api/automation');
    if (res.ok && res.data?.success && res.data.automation) {
      setDefaultVisibility(res.data.automation.default_visibility || 'private');
      if (res.data.automation.drive_folder_name) {
        setDriveFolderName(res.data.automation.drive_folder_name);
      }
    }
  }, []);

  const fetchRightsDeclaration = useCallback(async () => {
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        isActive?: boolean;
        declaration?: OperatorRightsDeclaration | null;
      }>('/api/rights-declaration');
      if (res.ok && res.data?.success) {
        setRightsActive(Boolean(res.data.isActive));
        setRightsDeclaration(res.data.declaration ?? null);
      }
    } finally {
      setLoadingRights(false);
    }
  }, []);

  const fetchJobs = useCallback(async () => {
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        jobs?: UploadJob[];
        error?: string;
      }>('/api/reels');
      if (res.ok && res.data?.success && res.data.jobs) {
        setJobs(res.data.jobs);
        setLoadJobsError(null);
      } else {
        setLoadJobsError(res.error || res.data?.error || 'Failed to load queue state.');
      }
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    fetchRightsDeclaration();
    fetchAutomationDefaults();
    fetchJobs();
    const interval = setInterval(fetchJobs, 4000);
    return () => clearInterval(interval);
  }, [fetchJobs, fetchRightsDeclaration, fetchAutomationDefaults]);

  const handleActivateStandingRights = async () => {
    setActivatingRights(true);
    setSubmissionFeedback(null);
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        isActive?: boolean;
        declaration?: OperatorRightsDeclaration;
        error?: string;
      }>('/api/rights-declaration', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          operatorIdentity: 'operator-admin',
          policyVersion: '1.0.0',
          status: 'ACTIVE',
        }),
      });
      if (res.ok && res.data?.success) {
        setRightsActive(Boolean(res.data.isActive));
        setRightsDeclaration(res.data.declaration ?? null);
        setSubmissionFeedback({
          type: 'success',
          message:
            'Standing content-rights declaration activated (v1.0.0). Future Reels can be submitted with a single click.',
        });
      } else {
        setSubmissionFeedback({
          type: 'error',
          message: res.error || res.data?.error || 'Failed to activate standing rights declaration.',
        });
      }
    } finally {
      setActivatingRights(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmissionFeedback(null);

    if (!reelUrl.trim() || !extractedShortcode) {
      setSubmissionFeedback({
        type: 'error',
        message:
          'Please paste a valid Instagram Reel URL (e.g. https://www.instagram.com/reel/Df22NkrBxal/).',
      });
      return;
    }

    if (!rightsActive) {
      setSubmissionFeedback({
        type: 'error',
        message:
          'Activate your one-time Standing Content-Rights Declaration above (or in Settings) before submitting.',
      });
      return;
    }

    setSubmitting(true);
    try {
      const idemKey = `idem_${extractedShortcode}_${acquisitionProvider}_${Date.now()}`;
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        duplicate?: boolean;
        paused?: boolean;
        budgetExhausted?: boolean;
        fallbackTriggered?: boolean;
        provider?: string | null;
        requiresManualMedia?: boolean;
        mediaRetrieved?: boolean;
        stageSummary?: SubmissionStageSummary;
        status?: string;
        message?: string;
        drive_file_url?: string | null;
        youtube_video_id?: string | null;
        youtube_video_url?: string | null;
        error?: string;
        job?: UploadJob;
      }>(
        '/api/reels/submit',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reelUrl: reelUrl.trim(),
            acquisitionProvider,
            idempotencyKey: idemKey,
            ...(directVideoUrl.trim() ? { directVideoUrl: directVideoUrl.trim() } : {}),
            ...(driveFileId.trim() ? { driveFileId: driveFileId.trim() } : {}),
          }),
        },
        120000
      );

      if (res.ok && res.data?.success) {
        if (res.data.duplicate) {
          setSubmissionFeedback({
            type: 'warning',
            message:
              res.data.message ||
              `Already Published: Reel #${extractedShortcode} has already been uploaded to YouTube. Duplicate upload prevented.`,
            stageSummary: res.data.stageSummary || null,
            fallbackTriggered: res.data.fallbackTriggered,
            provider: res.data.provider,
            driveFileUrl: res.data.drive_file_url || res.data.job?.drive_file_url || null,
            youtubeVideoId: res.data.youtube_video_id,
            youtubeVideoUrl: res.data.youtube_video_url,
          });
        } else if (res.data.requiresManualMedia) {
          setSubmissionFeedback({
            type: 'warning',
            message:
              res.data.message ||
              `URL accepted & metadata checked for #${extractedShortcode}, but automated extraction was blocked by Instagram. Select CREATOR_AUTHORIZED_URL or GOOGLE_DRIVE_SOURCE, or configure Apify / EXTERNAL_CLOUD_RESOLVER.`,
            stageSummary: res.data.stageSummary || null,
            fallbackTriggered: res.data.fallbackTriggered,
            provider: res.data.provider,
          });
        } else if (res.data.paused) {
          setSubmissionFeedback({
            type: 'info',
            message:
              res.data.message ||
              `Media retrieved for #${extractedShortcode}. Publishing schedule is currently paused.`,
            stageSummary: res.data.stageSummary || null,
            fallbackTriggered: res.data.fallbackTriggered,
            provider: res.data.provider,
          });
        } else {
          setSubmissionFeedback({
            type: 'success',
            message:
              res.data.message ||
              `Reel #${extractedShortcode} processed automatically. Status: ${res.data.job?.status ?? 'RECEIVED'}`,
            stageSummary: res.data.stageSummary || null,
            fallbackTriggered: res.data.fallbackTriggered,
            provider: res.data.provider,
            driveFileUrl: res.data.drive_file_url || res.data.job?.drive_file_url || null,
            youtubeVideoId: res.data.youtube_video_id || res.data.job?.youtube_video_id || null,
            youtubeVideoUrl: res.data.youtube_video_url || res.data.job?.youtube_video_url || null,
          });
          setReelUrl('');
          setDirectVideoUrl('');
          setDriveFileId('');
        }
      } else {
        setSubmissionFeedback({
          type: 'error',
          message: res.error || res.data?.error || res.data?.message || 'Failed to process Reel submission.',
          stageSummary: res.data?.stageSummary || null,
          fallbackTriggered: res.data?.fallbackTriggered,
          provider: res.data?.provider,
        });
      }
      await fetchJobs();
    } finally {
      setSubmitting(false);
    }
  };

  const handleAutomaticRetry = async (jobId: string, controlledOneTimeUpload = false) => {
    setRetryingJobId(jobId);
    setSubmissionFeedback(null);
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        message?: string;
        error?: string;
        drive_file_url?: string | null;
        youtube_video_id?: string | null;
        youtube_video_url?: string | null;
        job?: UploadJob;
      }>(
        `/api/uploads/${jobId}/retry`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(controlledOneTimeUpload ? { controlledOneTimeUpload: true } : {}),
        },
        120000
      );
      if (res.ok && res.data?.success) {
        setSubmissionFeedback({
          type: 'success',
          message: res.data.message || 'Automatic upload continuation completed.',
          driveFileUrl: res.data.drive_file_url || res.data.job?.drive_file_url || null,
          youtubeVideoId: res.data.youtube_video_id || res.data.job?.youtube_video_id || null,
          youtubeVideoUrl: res.data.youtube_video_url || res.data.job?.youtube_video_url || null,
          provider: res.data.job?.resolved_provider || null,
          fallbackTriggered: res.data.job?.resolved_provider === 'APIFY_FALLBACK',
        });
      } else {
        setSubmissionFeedback({
          type: 'error',
          message: res.error || res.data?.error || 'Automatic retry failed.',
        });
      }
      await fetchJobs();
    } finally {
      setRetryingJobId(null);
    }
  };

  return (
    <div className="p-4 sm:p-8 space-y-8 max-w-6xl w-full mx-auto">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-zinc-800">
        <div>
          <div className="flex items-center gap-2.5 mb-1.5">
            <div className="p-2 bg-gradient-to-tr from-rose-500/20 to-purple-500/20 border border-rose-500/30 rounded-xl text-rose-400">
              <Film className="w-6 h-6" />
            </div>
            <h1 className="text-2xl font-bold tracking-tight text-white">Submit Instagram Reel</h1>
          </div>
          <p className="text-sm text-zinc-400">
            Paste one Instagram Reel URL. AutoShorts resolves media, archives to Google Drive, and prepares or uploads YouTube Shorts using your configured visibility ({defaultVisibility.toUpperCase()}).
          </p>
        </div>

        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => fetchJobs()}
            className="flex items-center gap-2 px-3 py-2 bg-zinc-900 hover:bg-zinc-800 border border-zinc-700/80 rounded-xl text-xs font-medium text-zinc-300 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingJobs ? 'animate-spin' : ''}`} />
            Refresh Queue
          </button>
        </div>
      </div>

      {/* Mode Switcher Tabs */}
      <div role="tablist" aria-label="Submission mode" className="flex items-center gap-2 border-b border-zinc-800 pb-3">
        <button
          type="button"
          role="tab"
          aria-selected={submissionMode === 'single'}
          onClick={() => setSubmissionMode('single')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold transition-all cursor-pointer border ${
            submissionMode === 'single'
              ? 'bg-rose-500/15 text-rose-400 border-rose-500/30 shadow-sm'
              : 'border-transparent text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
          }`}
        >
          <Film className="w-4 h-4" />
          <span>Single Reel (1-Click)</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={submissionMode === 'bulk'}
          onClick={() => setSubmissionMode('bulk')}
          className={`flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-semibold transition-all cursor-pointer border ${
            submissionMode === 'bulk'
              ? 'bg-cyan-500/15 text-cyan-400 border-cyan-500/30 shadow-sm'
              : 'border-transparent text-zinc-400 hover:text-zinc-200 hover:bg-zinc-900'
          }`}
        >
          <ListOrdered className="w-4 h-4" />
          <span>Bulk Queue (Sequential)</span>
        </button>
      </div>

      {submissionMode === 'bulk' ? (
        <BulkQueueSection />
      ) : (
        <>
          {/* Standing Account Policy Strip */}
          <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2.5 text-xs">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-semibold border ${
              rightsActive
                ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                : 'bg-amber-500/10 text-amber-300 border-amber-500/20'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            {loadingRights
              ? 'Checking Rights Policy...'
              : rightsActive
              ? `Standing Rights Active (v${rightsDeclaration?.policy_version || '1.0.0'})`
              : 'Standing Rights Declaration Required'}
          </span>
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              defaultVisibility === 'private'
                ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20'
                : defaultVisibility === 'unlisted'
                ? 'bg-amber-500/10 text-amber-300 border-amber-500/20'
                : 'bg-rose-500/10 text-rose-300 border-rose-500/20'
            }`}
          >
            <YouTubeIcon className="w-3.5 h-3.5" />
            Visibility:{' '}
            {defaultVisibility === 'private'
              ? 'PRIVATE (Only You)'
              : defaultVisibility === 'unlisted'
              ? 'UNLISTED'
              : 'PUBLIC'}
          </span>
          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-cyan-500/10 text-cyan-300 border border-cyan-500/20 font-medium">
            <HardDrive className="w-3.5 h-3.5" />
            Archive: {driveFolderName}
          </span>
        </div>

        {!loadingRights && !rightsActive ? (
          <button
            type="button"
            onClick={handleActivateStandingRights}
            disabled={activatingRights}
            className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-500 text-white rounded-xl text-xs font-semibold transition-colors disabled:opacity-50"
          >
            {activatingRights ? 'Activating...' : 'Activate One-Time Rights Declaration'}
          </button>
        ) : (
          <Link
            href="/settings"
            className="text-xs text-zinc-400 hover:text-zinc-200 inline-flex items-center gap-1"
          >
            Manage account defaults <ChevronRight className="w-3.5 h-3.5" />
          </Link>
        )}
      </div>

      {/* Main Single-Field Form */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-8">
        <div className="lg:col-span-7 space-y-6">
          <form
            onSubmit={handleSubmit}
            className="bg-zinc-900/50 border border-zinc-800/80 rounded-2xl p-6 space-y-5 shadow-xl backdrop-blur-sm"
          >
            <div className="space-y-2">
              <label
                htmlFor="instagram-reel-url"
                className="text-sm font-semibold text-white block"
              >
                Instagram Reel URL
              </label>
              <input
                id="instagram-reel-url"
                type="text"
                placeholder="Paste Instagram Reel URL (e.g. https://www.instagram.com/reel/Df22NkrBxal/)"
                value={reelUrl}
                onChange={(e) => setReelUrl(e.target.value)}
                disabled={submitting}
                className="w-full bg-zinc-950 border border-zinc-700/80 rounded-xl px-4 py-3 text-sm text-white placeholder-zinc-500 focus:outline-none focus:ring-2 focus:ring-rose-500/50 focus:border-rose-500 transition disabled:opacity-60"
                required
              />

              {extractedShortcode ? (
                <div className="flex items-center gap-2 pt-1 text-xs">
                  <span className="text-zinc-400">Detected Shortcode:</span>
                  <span className="px-2 py-0.5 rounded-md bg-zinc-800 font-mono text-rose-300 border border-zinc-700">
                    {extractedShortcode}
                  </span>
                  <span className="text-emerald-400 flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Ready
                  </span>
                </div>
              ) : (
                reelUrl.trim().length > 0 && (
                  <p className="text-xs text-amber-400 pt-1">
                    Unrecognized Instagram Reel URL. Expected e.g. https://www.instagram.com/reel/Df22NkrBxal/
                  </p>
                )
              )}
            </div>

            <div className="space-y-2">
              <label
                htmlFor="acquisition-provider"
                className="text-xs font-semibold text-zinc-300 block"
              >
                Media Acquisition Provider
              </label>
              <select
                id="acquisition-provider"
                value={acquisitionProvider}
                onChange={(e) =>
                  setAcquisitionProvider(e.target.value as MediaAcquisitionProviderChoice)
                }
                disabled={submitting}
                className="w-full bg-zinc-950 border border-zinc-700/80 rounded-xl px-3.5 py-2.5 text-xs text-white focus:outline-none focus:ring-2 focus:ring-rose-500/50 focus:border-rose-500 transition disabled:opacity-60"
              >
                <option value="AUTO">Automatic (Public IG → Apify Fallback)</option>
                <option value="APIFY_FALLBACK">Apify Direct Fallback ($5/mo Cap)</option>
                <option value="PUBLIC_IG_NATIVE">Public Instagram Native Probe Only</option>
                <option value="EXTERNAL_CLOUD_RESOLVER">External Cloud Resolver Service</option>
                <option value="CREATOR_AUTHORIZED_URL">Creator-Authorized Direct MP4 URL</option>
                <option value="GOOGLE_DRIVE_SOURCE">Existing Google Drive File ID</option>
              </select>
            </div>

            {(acquisitionProvider === 'CREATOR_AUTHORIZED_URL' ||
              acquisitionProvider === 'USER_DIRECT_STREAM') && (
              <div className="space-y-2">
                <label
                  htmlFor="direct-video-url"
                  className="text-xs font-semibold text-zinc-300 block"
                >
                  Creator-Authorized Direct MP4 URL
                </label>
                <input
                  id="direct-video-url"
                  type="url"
                  placeholder="https://cdn.example.com/reel.mp4"
                  value={directVideoUrl}
                  onChange={(e) => setDirectVideoUrl(e.target.value)}
                  disabled={submitting}
                  className="w-full bg-zinc-950 border border-zinc-700/80 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-zinc-500 focus:outline-none focus:ring-2 focus:ring-rose-500/50 focus:border-rose-500 transition"
                />
              </div>
            )}

            {acquisitionProvider === 'GOOGLE_DRIVE_SOURCE' && (
              <div className="space-y-2">
                <label
                  htmlFor="drive-file-id"
                  className="text-xs font-semibold text-zinc-300 block"
                >
                  Authorized Google Drive File ID
                </label>
                <input
                  id="drive-file-id"
                  type="text"
                  placeholder="1AbCdEfGhIjKlMnOpQrStUvWxYz"
                  value={driveFileId}
                  onChange={(e) => setDriveFileId(e.target.value)}
                  disabled={submitting}
                  className="w-full bg-zinc-950 border border-zinc-700/80 rounded-xl px-3.5 py-2.5 text-xs text-white placeholder-zinc-500 focus:outline-none focus:ring-2 focus:ring-rose-500/50 focus:border-rose-500 transition"
                />
              </div>
            )}

            {submissionFeedback && (
              <div
                className={`p-3.5 rounded-xl border text-xs flex flex-col gap-2 ${
                  submissionFeedback.type === 'success'
                    ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
                    : submissionFeedback.type === 'error'
                    ? 'bg-rose-500/10 border-rose-500/20 text-rose-300'
                    : submissionFeedback.type === 'warning'
                    ? 'bg-amber-500/10 border-amber-500/20 text-amber-300'
                    : 'bg-blue-500/10 border-blue-500/20 text-blue-300'
                }`}
              >
                <div className="flex items-start gap-2.5">
                  {submissionFeedback.type === 'success' ? (
                    <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
                  ) : (
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  )}
                  <span className="leading-relaxed">{submissionFeedback.message}</span>
                </div>
                {submissionFeedback.stageSummary && (
                  <div className="pl-6 grid grid-cols-2 sm:grid-cols-5 gap-1.5 pt-1 text-[10px]">
                    {[
                      { label: 'URL Accepted', done: submissionFeedback.stageSummary.urlAccepted },
                      { label: 'Metadata', done: submissionFeedback.stageSummary.metadataExtracted },
                      { label: 'Media Retrieved', done: submissionFeedback.stageSummary.mediaRetrieved },
                      { label: 'Drive Archived', done: submissionFeedback.stageSummary.videoArchived },
                      { label: 'Ready / Published', done: submissionFeedback.stageSummary.readyForPublishing },
                    ].map((s) => (
                      <span
                        key={s.label}
                        className={`px-2 py-1 rounded border font-medium text-center ${
                          s.done
                            ? 'bg-emerald-500/15 border-emerald-500/30 text-emerald-300'
                            : 'bg-zinc-900/80 border-zinc-800 text-zinc-400'
                        }`}
                      >
                        {s.done ? '✓ ' : '• '}
                        {s.label}
                      </span>
                    ))}
                  </div>
                )}
                {(submissionFeedback.driveFileUrl || submissionFeedback.youtubeVideoUrl || submissionFeedback.fallbackTriggered) && (
                  <div className="pl-6 pt-1 flex flex-wrap items-center gap-2">
                    {submissionFeedback.fallbackTriggered && (
                      <span className="inline-flex items-center px-2 py-1 rounded bg-purple-500/15 border border-purple-500/30 text-purple-200 text-[10px] font-semibold">
                        Resolved via Automatic Apify Fallback
                      </span>
                    )}
                    {submissionFeedback.driveFileUrl && (
                      <a
                        href={submissionFeedback.driveFileUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-cyan-500/20 hover:bg-cyan-500/30 text-cyan-200 border border-cyan-500/30 rounded-lg font-medium transition-colors"
                      >
                        <HardDrive className="w-3.5 h-3.5" />
                        <span>View Drive Archive ↗</span>
                      </a>
                    )}
                    {submissionFeedback.youtubeVideoUrl && (
                      <a
                        href={submissionFeedback.youtubeVideoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-emerald-500/20 hover:bg-emerald-500/30 text-emerald-200 border border-emerald-500/30 rounded-lg font-medium transition-colors"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                        <span>View Published YouTube Short ↗</span>
                      </a>
                    )}
                  </div>
                )}
              </div>
            )}

            <button
              type="submit"
              disabled={submitting || !reelUrl.trim() || !rightsActive}
              className="w-full py-3 px-5 bg-gradient-to-r from-rose-600 to-pink-600 hover:from-rose-500 hover:to-pink-500 disabled:from-zinc-800 disabled:to-zinc-800 disabled:text-zinc-500 text-white font-semibold rounded-xl text-sm flex items-center justify-center gap-2 shadow-lg shadow-rose-900/20 transition-all"
            >
              {submitting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Processing Reel Automatically (Resolving, Archiving &amp; Publishing)...</span>
                </>
              ) : (
                <>
                  <UploadCloud className="w-4 h-4" />
                  <span>Process Reel Automatically</span>
                </>
              )}
            </button>
          </form>

          {/* Pipeline Stages Overview */}
          <div className="bg-zinc-900/40 border border-zinc-800/80 rounded-2xl p-5 space-y-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              Automated Cloud Pipeline
            </h2>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-300">
              {PIPELINE_STAGES.map((stage, idx) => (
                <React.Fragment key={stage.key}>
                  <span className="px-2.5 py-1 rounded-lg bg-zinc-950 border border-zinc-800 font-medium">
                    {stage.label}
                  </span>
                  {idx < PIPELINE_STAGES.length - 1 && (
                    <ChevronRight className="w-3 h-3 text-zinc-600" />
                  )}
                </React.Fragment>
              ))}
            </div>
          </div>
        </div>

        {/* Right Column: Live Recent Jobs */}
        <div className="lg:col-span-5 space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-semibold text-white">Live Processing Queue</h2>
            <Link
              href="/uploads"
              className="text-xs text-rose-400 hover:text-rose-300 font-medium"
            >
              Full Upload History →
            </Link>
          </div>

          {loadJobsError && (
            <InlineNoticeBanner type="warning" message={loadJobsError} />
          )}

          <div className="space-y-3">
            {jobs.length === 0 ? (
              <div className="bg-zinc-900/50 border border-zinc-800 rounded-2xl p-8 text-center text-xs text-zinc-500">
                No Reel jobs yet. Paste an Instagram Reel URL to launch the automated pipeline.
              </div>
            ) : (
              jobs.slice(0, 6).map((job) => {
                const badge = getJobStatusBadge(job.status, job.error_details);
                const isRetrying = retryingJobId === job.id;
                const isControlledReady = job.status === 'MEDIA_AVAILABLE';
                const canAutoRetry =
                  isControlledReady ||
                  job.status === 'FAILED' ||
                  job.status === 'WAITING_FOR_AUTHORIZED_MEDIA' ||
                  job.status === 'AMBIGUOUS_UPLOAD';

                return (
                  <div
                    key={job.id}
                    className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-white truncate">
                          {job.caption || `Reel #${job.shortcode || job.reel_id}`}
                        </p>
                        <p className="text-[11px] text-zinc-400 font-mono mt-0.5">
                          @{job.account_username} • {job.shortcode || job.reel_id}
                          {job.resolved_provider ? ` • ${job.resolved_provider}` : ''} •{' '}
                          {formatRelativeTime(job.updated_at || job.created_at)}
                        </p>
                      </div>
                      <span
                        className={`shrink-0 inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-[10px] font-semibold border ${badge.bg} ${badge.text} ${badge.border}`}
                      >
                        {badge.label}
                      </span>
                    </div>

                    {job.error_details && (
                      <p className="text-[11px] text-rose-300 bg-rose-500/10 border border-rose-500/20 rounded-xl p-2 break-words">
                        {job.error_details}
                      </p>
                    )}

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex items-center gap-3 text-[11px]">
                        {job.drive_file_url && (
                          <a
                            href={job.drive_file_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-cyan-400 hover:underline font-medium"
                          >
                            <HardDrive className="w-3 h-3" />
                            Drive Archive
                            <ExternalLink className="w-2.5 h-2.5" />
                          </a>
                        )}
                        {job.youtube_video_url && (
                          <a
                            href={job.youtube_video_url}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-red-400 hover:underline font-semibold"
                          >
                            <YouTubeIcon className="w-3 h-3" />
                            YouTube Short ({(job.youtube_privacy_status || defaultVisibility).toUpperCase()})
                            <ExternalLink className="w-2.5 h-2.5" />
                          </a>
                        )}
                      </div>

                      {canAutoRetry && (
                        <button
                          type="button"
                          onClick={() => handleAutomaticRetry(job.id, isControlledReady)}
                          disabled={isRetrying}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/30 text-[11px] font-semibold disabled:opacity-50"
                        >
                          <RotateCcw className={`w-3 h-3 ${isRetrying ? 'animate-spin' : ''}`} />
                          {isRetrying
                            ? 'Processing...'
                            : isControlledReady
                            ? 'Continue Controlled Upload (Keep Schedule Paused)'
                            : 'Retry Automatically'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
      </>
      )}
    </div>
  );
}
