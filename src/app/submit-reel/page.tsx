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
  ChevronDown,
  ChevronUp,
  RotateCcw,
  Sparkles,
  Rocket,
  Clock,
  Lock,
} from 'lucide-react';
import { YouTubeIcon } from '@/components/ui/Icons';
import {
  UploadJob,
  SourceAuthorization,
  AutomationSettings,
  PublishingVisibility,
  MediaAcquisitionProviderChoice,
} from '@/types';
import { getJobStatusBadge, formatRelativeTime, formatHumanReadableJobError } from '@/lib/utils';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { authFetch } from '@/lib/clientAuthFetch';
import { InlineNoticeBanner } from '@/components/ui/PageStateCard';
import { BulkQueueSection } from '@/components/dashboard/BulkQueueSection';
import {
  MetadataPreviewTarget,
  MetadataPublishModal,
} from '@/components/uploads/MetadataPublishModal';

const PIPELINE_STAGES: ReadonlyArray<{ key: string; label: string }> = [
  { key: 'SUBMITTED', label: 'Submitted' },
  { key: 'RIGHTS_VALIDATED', label: 'Rights Validated' },
  { key: 'MEDIA_RETRIEVED', label: 'Media Retrieved' },
  { key: 'DRIVE_ARCHIVED', label: 'Drive Archived' },
  { key: 'METADATA_VALIDATED', label: 'Metadata Validated' },
  { key: 'QUEUED_FOR_UPLOAD', label: 'Queued / Uploading' },
  { key: 'YOUTUBE_PROCESSING', label: 'YT Processing' },
  { key: 'COMPLETED', label: 'Completed' },
];

interface SubmissionStageSummary {
  urlAccepted: boolean;
  rightsVerified?: boolean;
  metadataExtracted: boolean;
  mediaRetrieved: boolean;
  videoArchived: boolean;
  metadataValidated?: boolean;
  readyForPublishing: boolean;
  published: boolean;
  currentStage: string;
  requiresManualAction: boolean;
  honestMessage: string;
}

export default function SubmitReelPage() {
  const [submissionMode, setSubmissionMode] = useState<'single' | 'bulk'>('single');
  const [reelUrl, setReelUrl] = useState('');
  const [showAdvancedSettings, setShowAdvancedSettings] = useState(false);
  const [acquisitionProvider, setAcquisitionProvider] =
    useState<MediaAcquisitionProviderChoice>('AUTO');
  const [directVideoUrl, setDirectVideoUrl] = useState('');
  const [driveFileId, setDriveFileId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [recoveringJobId, setRecoveringJobId] = useState<string | null>(null);
  const [authorizingJobId, setAuthorizingJobId] = useState<string | null>(null);
  const [isProduction, setIsProduction] = useState(false);
  const [manualPublishEnabled, setManualPublishEnabled] = useState(false);
  const [apifyRemainingUsd, setApifyRemainingUsd] = useState<number | null>(null);
  const [apifyCeilingUsd, setApifyCeilingUsd] = useState<number>(5.0);
  const [modalState, setModalState] = useState<{
    target: MetadataPreviewTarget;
    initialMode: 'preview' | 'confirm_publish';
  } | null>(null);

  const [sourceAuthorizations, setSourceAuthorizations] = useState<SourceAuthorization[]>([]);
  const [sourceLookup, setSourceLookup] = useState<{
    handle: string | null;
    authorized: boolean;
    code: string;
    reason: string;
  } | null>(null);
  const [loadingSources, setLoadingSources] = useState<boolean>(true);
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

  const fetchSourceAuthorizations = useCallback(async () => {
    try {
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        authorizations?: SourceAuthorization[];
      }>('/api/sources/authorizations');
      if (res.ok && res.data?.success && res.data.authorizations) {
        setSourceAuthorizations(res.data.authorizations);
      }
    } finally {
      setLoadingSources(false);
    }
  }, []);

  const fetchJobs = useCallback(async () => {
    try {
      const [reelsRes, uploadsRes, dashRes] = await Promise.all([
        fetchJsonWithTimeout<{
          success: boolean;
          jobs?: UploadJob[];
          error?: string;
        }>('/api/reels'),
        fetchJsonWithTimeout<{
          success: boolean;
          isProduction?: boolean;
          manualPublishEnabled?: boolean;
        }>('/api/uploads'),
        fetchJsonWithTimeout<{
          success: boolean;
          metrics?: {
            ingestion?: {
              apifyBudget?: {
                hardMonthlyCeilingUsd?: number;
                monthlyRemainingUsd?: number;
              };
            };
          };
        }>('/api/dashboard'),
      ]);
      if (reelsRes.ok && reelsRes.data?.success && reelsRes.data.jobs) {
        setJobs(reelsRes.data.jobs);
        setLoadJobsError(null);
      } else {
        setLoadJobsError(reelsRes.error || reelsRes.data?.error || 'Failed to load queue state.');
      }
      if (uploadsRes.ok && uploadsRes.data?.success) {
        setIsProduction(Boolean(uploadsRes.data.isProduction));
        setManualPublishEnabled(Boolean(uploadsRes.data.manualPublishEnabled));
      }
      const budget = dashRes.data?.metrics?.ingestion?.apifyBudget;
      if (budget && typeof budget.monthlyRemainingUsd === 'number') {
        setApifyRemainingUsd(budget.monthlyRemainingUsd);
        if (typeof budget.hardMonthlyCeilingUsd === 'number') {
          setApifyCeilingUsd(budget.hardMonthlyCeilingUsd);
        }
      }
    } finally {
      setLoadingJobs(false);
    }
  }, []);

  useEffect(() => {
    fetchSourceAuthorizations();
    fetchAutomationDefaults();
    fetchJobs();
    const interval = setInterval(fetchJobs, 4000);
    return () => clearInterval(interval);
  }, [fetchJobs, fetchSourceAuthorizations, fetchAutomationDefaults]);

  useEffect(() => {
    if (!extractedShortcode) {
      setSourceLookup(null);
      return;
    }
    let cancelled = false;
    fetchJsonWithTimeout<{
      success: boolean;
      lookup?: {
        handle: string | null;
        authorized: boolean;
        code: string;
        reason: string;
      } | null;
    }>(`/api/sources/authorizations?reelUrl=${encodeURIComponent(reelUrl.trim())}`).then((res) => {
      if (!cancelled && res.ok && res.data?.success && res.data.lookup) {
        setSourceLookup(res.data.lookup);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [extractedShortcode, reelUrl]);

  const handleJobAuthorizationAction = async (
    job: UploadJob,
    action: 'APPROVE_JOB_AND_SOURCE' | 'APPROVE_JOB_ONLY' | 'REJECT_JOB'
  ) => {
    setAuthorizingJobId(job.id);
    setSubmissionFeedback(null);
    try {
      const res = await authFetch('/api/sources/authorizations', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jobId: job.id,
          action,
          autoAdvance: action !== 'REJECT_JOB',
        }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success) {
        setSubmissionFeedback({
          type: action === 'REJECT_JOB' ? 'warning' : 'success',
          message:
            data.message ||
            (action === 'REJECT_JOB'
              ? `Rejected Reel #${job.shortcode || job.reel_id}.`
              : `Authorized source & advanced Reel #${job.shortcode || job.reel_id}.`),
          driveFileUrl: data.job?.drive_file_url || null,
          youtubeVideoId: data.job?.youtube_video_id || null,
          youtubeVideoUrl: data.job?.youtube_video_url || null,
        });
        await Promise.all([fetchSourceAuthorizations(), fetchJobs()]);
      } else {
        setSubmissionFeedback({
          type: 'error',
          message: data.error || 'Failed to update source authorization.',
        });
      }
    } finally {
      setAuthorizingJobId(null);
    }
  };

  const toPreviewTarget = (job: UploadJob): MetadataPreviewTarget => {
    const parseArr = (raw?: string | null): string[] => {
      if (!raw) return [];
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
      } catch {
        return [];
      }
    };
    return {
      id: job.id,
      shortcode: job.shortcode || job.reel_id.replace(/^reel_/, ''),
      accountUsername: job.account_username,
      status: job.status,
      originalReelUrl: job.original_reel_url,
      thumbnailUrl: job.thumbnail_url,
      driveFileId: job.drive_file_id,
      driveFileUrl: job.drive_file_url,
      youtubeVideoId: job.youtube_video_id,
      youtubeVideoUrl: job.youtube_video_url,
      youtubePrivacyStatus: job.youtube_privacy_status,
      rightsConfirmed: Boolean(job.rights_confirmed),
      rightsStatus: job.rights_status ?? undefined,
      rightsDecidedAt: job.rights_decided_at ?? null,
      rightsOperatorIdentity: job.rights_operator_identity ?? null,
      rightsEvidence: job.rights_evidence ?? null,
      originalCaption: job.original_caption ?? job.caption ?? null,
      aiYoutubeTitle: job.ai_youtube_title ?? null,
      aiYoutubeDescription: job.ai_youtube_description ?? null,
      aiHashtags: parseArr(job.ai_hashtags_json),
      aiKeywords: parseArr(job.ai_keywords_json),
      aiYoutubeCategory: job.ai_youtube_category ?? null,
      aiModel: job.ai_model ?? null,
      aiGeneratedAt: job.ai_generated_at ?? null,
      aiGenerationStatus: job.ai_generation_status ?? null,
      aiOriginalityStatus: job.ai_originality_status ?? null,
      aiOriginalityReason: job.ai_originality_reason ?? null,
      aiSimilarityScore: job.ai_similarity_score ?? null,
      publishingMode: job.publishing_mode ?? null,
      errorDetails: job.error_details ?? null,
    };
  };

  const handleRecoverJob = async (jobId: string) => {
    setRecoveringJobId(jobId);
    setSubmissionFeedback(null);
    try {
      const res = await authFetch(`/api/uploads/${encodeURIComponent(jobId)}/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success) {
        setSubmissionFeedback({
          type: 'success',
          message:
            data.message ||
            'Reel media retrieved, archived to Google Drive, and AI metadata prepared.',
          driveFileUrl: data.job?.drive_file_url || null,
          provider: data.job?.resolved_provider || null,
        });
      } else {
        const readable = formatHumanReadableJobError(data.error || data.message);
        setSubmissionFeedback({
          type: 'error',
          message: readable.summary || data.error || data.message || 'Recovery could not complete.',
        });
      }
      await fetchJobs();
    } finally {
      setRecoveringJobId(null);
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

    setSubmitting(true);
    try {
      const effectiveProvider: MediaAcquisitionProviderChoice = showAdvancedSettings
        ? acquisitionProvider
        : 'AUTO';
      const idemKey = `idem_${extractedShortcode}_${effectiveProvider}_${Date.now()}`;
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        duplicate?: boolean;
        paused?: boolean;
        waitingForAuthorization?: boolean;
        queuedForUpload?: boolean;
        youtubeProcessing?: boolean;
        retryScheduled?: boolean;
        budgetExhausted?: boolean;
        fallbackTriggered?: boolean;
        provider?: string | null;
        apifyBudget?: {
          hardMonthlyCeilingUsd?: number;
          monthlyRemainingUsd?: number;
        } | null;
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
            acquisitionProvider: effectiveProvider,
            prepareForManualPublish: true,
            autoQueueWhenScheduleActive: true,
            idempotencyKey: idemKey,
            ...(showAdvancedSettings && directVideoUrl.trim() ? { directVideoUrl: directVideoUrl.trim() } : {}),
            ...(showAdvancedSettings && driveFileId.trim() ? { driveFileId: driveFileId.trim() } : {}),
          }),
        },
        120000
      );

      if (res.data?.apifyBudget && typeof res.data.apifyBudget.monthlyRemainingUsd === 'number') {
        setApifyRemainingUsd(res.data.apifyBudget.monthlyRemainingUsd);
      }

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
        } else if (res.data.waitingForAuthorization) {
          setSubmissionFeedback({
            type: 'warning',
            message:
              res.data.message ||
              `Authorization Required: Reel #${extractedShortcode} is held in WAITING_FOR_AUTHORIZATION. Approve this source in the Live Queue or Settings to continue automatically.`,
            stageSummary: res.data.stageSummary || null,
            provider: res.data.provider,
          });
        } else if (res.data.requiresManualMedia) {
          const readable = formatHumanReadableJobError(res.data.message);
          setSubmissionFeedback({
            type: 'warning',
            message: readable.summary || res.data.message || `Media retrieval paused for #${extractedShortcode}.`,
            stageSummary: res.data.stageSummary || null,
            fallbackTriggered: res.data.fallbackTriggered,
            provider: res.data.provider,
          });
        } else if (res.data.paused) {
          setSubmissionFeedback({
            type: 'info',
            message:
              res.data.message ||
              `Reel #${extractedShortcode} archived to Drive and AI metadata validated. Scheduled auto-publishing is paused in Settings.`,
            stageSummary: res.data.stageSummary || null,
            fallbackTriggered: res.data.fallbackTriggered,
            provider: res.data.provider,
            driveFileUrl: res.data.drive_file_url || res.data.job?.drive_file_url || null,
          });
        } else {
          setSubmissionFeedback({
            type: 'success',
            message:
              res.data.message ||
              `Reel #${extractedShortcode} processed automatically. Status: ${res.data.job?.status ?? 'SUBMITTED'}`,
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
        const rawErr = res.error || res.data?.error || res.data?.message || 'Failed to process Reel submission.';
        const readable = formatHumanReadableJobError(rawErr);
        setSubmissionFeedback({
          type: 'error',
          message: readable.recoveryAction
            ? `${readable.summary} Next: ${readable.recoveryAction}`
            : readable.summary || rawErr,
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
          {/* Source Authorization & Policy Summary Strip */}
          {(() => {
            const activeAuthCount = sourceAuthorizations.filter(
              (a) => a.status === 'ACTIVE' && (!a.expires_at || Date.parse(a.expires_at) > Date.now())
            ).length;
            return (
              <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4 flex flex-col md:flex-row md:items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5 text-xs">
                  <span
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-semibold border ${
                      activeAuthCount > 0
                        ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                        : 'bg-amber-500/10 text-amber-300 border-amber-500/20'
                    }`}
                  >
                    <ShieldCheck className="w-3.5 h-3.5" />
                    {loadingSources
                      ? 'Checking Source Authorizations...'
                      : activeAuthCount > 0
                      ? `${activeAuthCount} Authorized Creator ${activeAuthCount === 1 ? 'Source' : 'Sources'}`
                      : 'No Sources Pre-Authorized (Held for Review)'}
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
                  {apifyRemainingUsd !== null && (
                    <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-purple-500/10 text-purple-300 border border-purple-500/20 font-medium">
                      Apify Remaining: ${apifyRemainingUsd.toFixed(2)} / ${apifyCeilingUsd.toFixed(2)}
                    </span>
                  )}
                </div>

                <Link
                  href="/settings"
                  className="text-xs text-cyan-400 hover:text-cyan-300 inline-flex items-center gap-1 font-medium shrink-0"
                >
                  Manage Authorized Sources <ChevronRight className="w-3.5 h-3.5" />
                </Link>
              </div>
            );
          })()}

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
                <div className="flex flex-wrap items-center gap-2 pt-1 text-xs">
                  <span className="text-zinc-400">Detected Shortcode:</span>
                  <span className="px-2 py-0.5 rounded-md bg-zinc-800 font-mono text-rose-300 border border-zinc-700">
                    {extractedShortcode}
                  </span>
                  <span className="text-emerald-400 flex items-center gap-1">
                    <CheckCircle2 className="w-3.5 h-3.5" /> Ready
                  </span>
                  {sourceLookup && (
                    <span
                      className={`px-2 py-0.5 rounded-full text-[11px] font-semibold border ${
                        sourceLookup.authorized
                          ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                          : sourceLookup.code === 'AUTHORIZATION_REVOKED'
                          ? 'bg-rose-500/10 border-rose-500/25 text-rose-300'
                          : 'bg-amber-500/10 border-amber-500/25 text-amber-300'
                      }`}
                    >
                      {sourceLookup.authorized
                        ? `Authorized Source${sourceLookup.handle ? ` (@${sourceLookup.handle})` : ''}`
                        : sourceLookup.code === 'AUTHORIZATION_REVOKED'
                        ? `Access Revoked (@${sourceLookup.handle})`
                        : sourceLookup.handle
                        ? `Authorization Required (@${sourceLookup.handle})`
                        : 'Source Rights Checked Automatically on Submit'}
                    </span>
                  )}
                </div>
              ) : (
                reelUrl.trim().length > 0 && (
                  <p className="text-xs text-amber-400 pt-1">
                    Unrecognized Instagram Reel URL. Expected e.g. https://www.instagram.com/reel/Df22NkrBxal/
                  </p>
                )
              )}
            </div>

            {/* Clean Default Provider UX + Optional Collapsible Advanced Settings */}
            <div className="p-3.5 rounded-xl bg-zinc-950/70 border border-zinc-800/80 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <span className="text-xs font-semibold text-white block">
                    Retrieval Mode: Automatic — Recommended
                  </span>
                  <span className="text-[11px] text-zinc-400">
                    Tries direct Instagram retrieval first, with automatic budget-capped Apify fallback when Instagram gates direct access.
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setShowAdvancedSettings((prev) => !prev)}
                  className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-[11px] font-medium text-zinc-300"
                >
                  <span>Advanced Settings</span>
                  {showAdvancedSettings ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
                </button>
              </div>

              {showAdvancedSettings && (
                <div className="pt-2.5 mt-2 border-t border-zinc-800 space-y-3">
                  <div className="space-y-1.5">
                    <label
                      htmlFor="acquisition-provider"
                      className="text-xs font-semibold text-zinc-300 block"
                    >
                      Custom Retrieval Override (Optional)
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
                      <option value="AUTO">Automatic — Recommended</option>
                      <option value="APIFY_FALLBACK">Apify Direct Fallback ($5/mo Cap)</option>
                      <option value="PUBLIC_IG_NATIVE">Public Instagram Native Probe Only</option>
                      <option value="EXTERNAL_CLOUD_RESOLVER">External Cloud Resolver Service</option>
                      <option value="CREATOR_AUTHORIZED_URL">Creator-Authorized Direct MP4 URL</option>
                      <option value="GOOGLE_DRIVE_SOURCE">Existing Google Drive File ID</option>
                    </select>
                  </div>

                  {(acquisitionProvider === 'CREATOR_AUTHORIZED_URL' ||
                    acquisitionProvider === 'USER_DIRECT_STREAM') && (
                    <div className="space-y-1.5">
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
                    <div className="space-y-1.5">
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
                </div>
              )}
            </div>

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
                  <div className="pl-6 grid grid-cols-2 sm:grid-cols-6 gap-1.5 pt-1 text-[10px]">
                    {[
                      { label: 'URL Accepted', done: submissionFeedback.stageSummary.urlAccepted },
                      {
                        label: 'Rights Verified',
                        done: Boolean(submissionFeedback.stageSummary.rightsVerified),
                      },
                      { label: 'Media Retrieved', done: submissionFeedback.stageSummary.mediaRetrieved },
                      { label: 'Drive Archived', done: submissionFeedback.stageSummary.videoArchived },
                      {
                        label: 'Metadata Validated',
                        done: Boolean(submissionFeedback.stageSummary.metadataValidated),
                      },
                      { label: 'Uploaded', done: submissionFeedback.stageSummary.published },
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
              disabled={submitting || !reelUrl.trim()}
              className="w-full py-3 px-5 bg-gradient-to-r from-rose-600 to-pink-600 hover:from-rose-500 hover:to-pink-500 disabled:from-zinc-800 disabled:to-zinc-800 disabled:text-zinc-500 text-white font-semibold rounded-xl text-sm flex items-center justify-center gap-2 shadow-lg shadow-rose-900/20 transition-all"
            >
              {submitting ? (
                <>
                  <RefreshCw className="w-4 h-4 animate-spin" />
                  <span>Running Automatic Pipeline (Rights → Media → Drive → AI → Upload)...</span>
                </>
              ) : (
                <>
                  <UploadCloud className="w-4 h-4" />
                  <span>Submit Reel &amp; Run Pipeline</span>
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
                const isRecovering = recoveringJobId === job.id;
                const isAuthorizing = authorizingJobId === job.id;
                const isWaitingAuth = job.status === 'WAITING_FOR_AUTHORIZATION';
                const isPermFailed = job.status === 'PERMANENTLY_FAILED' || job.status === 'FAILED';
                const isControlledReady =
                  job.status === 'MEDIA_AVAILABLE' ||
                  job.status === 'STORED_IN_DRIVE' ||
                  job.status === 'DRIVE_ARCHIVED' ||
                  job.status === 'METADATA_VALIDATED' ||
                  job.status === 'QUEUED_FOR_UPLOAD';
                const canRecover = !job.drive_file_id && !job.youtube_video_id && job.status !== 'COMPLETED' && !isWaitingAuth;
                const canAutoRetry =
                  isControlledReady ||
                  job.status === 'FAILED' ||
                  job.status === 'FAILED_RETRYING' ||
                  job.status === 'WAITING_FOR_AUTHORIZED_MEDIA' ||
                  job.status === 'AMBIGUOUS_UPLOAD';
                const readableErr = formatHumanReadableJobError(job.permanent_failure_reason || job.error_details);
                const rightsConfirmedExplicit =
                  Boolean(job.rights_confirmed) && job.rights_status === 'RIGHTS_CONFIRMED';
                const aiValidated =
                  job.ai_generation_status === 'COMPLETED' && job.ai_originality_status === 'PASSED';
                const publishEligible = Boolean(
                  job.drive_file_id && !job.youtube_video_id && rightsConfirmedExplicit && aiValidated
                );

                return (
                  <div
                    key={job.id}
                    className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4 space-y-2.5"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-xs font-semibold text-white truncate">
                          {job.ai_youtube_title || job.caption || `Reel #${job.shortcode || job.reel_id}`}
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

                    <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                      <span
                        className={`px-2 py-0.5 rounded border font-medium ${
                          rightsConfirmedExplicit
                            ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
                            : job.rights_status === 'RIGHTS_REJECTED'
                            ? 'bg-rose-500/10 border-rose-500/20 text-rose-300'
                            : 'bg-amber-500/10 border-amber-500/20 text-amber-300'
                        }`}
                      >
                        {rightsConfirmedExplicit
                          ? job.source_authorization_id
                            ? 'Authorized Source'
                            : 'Rights Confirmed'
                          : job.rights_status === 'RIGHTS_REJECTED'
                          ? 'Access Revoked / Rejected'
                          : 'Authorization Required'}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded border font-medium ${
                          aiValidated
                            ? 'bg-cyan-500/10 border-cyan-500/20 text-cyan-300'
                            : 'bg-zinc-900 border-zinc-700 text-zinc-400'
                        }`}
                      >
                        AI: {aiValidated ? 'Originality Passed' : `${job.ai_generation_status || 'PENDING'} / ${job.ai_originality_status || 'PENDING'}`}
                      </span>
                      {job.auto_recovered && (
                        <span className="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/20 text-emerald-300 font-medium">
                          Auto-Recovered
                        </span>
                      )}
                      {job.retry_count > 0 && (
                        <span className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-amber-300 font-mono">
                          Retries: {job.retry_count}/{job.max_retries}
                          {job.next_retry_at ? ` • Next ${formatRelativeTime(job.next_retry_at)}` : ''}
                        </span>
                      )}
                    </div>

                    {readableErr.summary && (
                      <div
                        className={`text-[11px] rounded-xl p-2 space-y-0.5 break-words border ${
                          isPermFailed
                            ? 'text-rose-200 bg-rose-500/10 border-rose-500/20'
                            : 'text-amber-200 bg-amber-500/10 border-amber-500/20'
                        }`}
                      >
                        <p>{readableErr.summary}</p>
                        {readableErr.recoveryAction && (
                          <p className="text-[10px] opacity-90">
                            Next: {readableErr.recoveryAction}
                          </p>
                        )}
                      </div>
                    )}

                    {/* 1-Click Source Authorization Controls when held for review */}
                    {isWaitingAuth && (
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {job.account_username && job.account_username !== 'creator' && (
                          <button
                            type="button"
                            disabled={isAuthorizing}
                            onClick={() => handleJobAuthorizationAction(job, 'APPROVE_JOB_AND_SOURCE')}
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold disabled:opacity-50"
                          >
                            <ShieldCheck className="w-3 h-3" />
                            <span>{isAuthorizing ? 'Authorizing...' : `Authorize @${job.account_username}`}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={isAuthorizing}
                          onClick={() => handleJobAuthorizationAction(job, 'APPROVE_JOB_ONLY')}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 text-[11px] font-semibold disabled:opacity-50"
                        >
                          Approve This Reel
                        </button>
                        <button
                          type="button"
                          disabled={isAuthorizing}
                          onClick={() => handleJobAuthorizationAction(job, 'REJECT_JOB')}
                          className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 text-[11px] font-semibold disabled:opacity-50"
                        >
                          Reject
                        </button>
                      </div>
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

                      <details className="text-[11px]">
                        <summary className="cursor-pointer text-zinc-400 hover:text-zinc-200 select-none font-medium">
                          Troubleshooting Controls
                        </summary>
                        <div className="flex flex-wrap items-center gap-1.5 pt-2">
                          <button
                            type="button"
                            onClick={() =>
                              setModalState({
                                target: toPreviewTarget(job),
                                initialMode: 'preview',
                              })
                            }
                            className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-cyan-500/15 hover:bg-cyan-500/25 text-cyan-200 border border-cyan-500/30 text-[11px] font-semibold"
                          >
                            <Sparkles className="w-3 h-3" />
                            Preview &amp; Metadata
                          </button>

                          {Boolean(job.drive_file_id) && !job.youtube_video_id && (
                            <button
                              type="button"
                              disabled={!manualPublishEnabled || !publishEligible}
                              onClick={() =>
                                setModalState({
                                  target: toPreviewTarget(job),
                                  initialMode: 'confirm_publish',
                                })
                              }
                              title={
                                !publishEligible
                                  ? 'Requires Drive video, confirmed rights, and PASSED AI metadata'
                                  : !manualPublishEnabled
                                  ? 'Manual Publishing Authorization is LOCKED (OFF)'
                                  : 'Manual override publish'
                              }
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-600/20 hover:bg-emerald-600/30 text-emerald-300 border border-emerald-500/30 text-[11px] font-semibold disabled:opacity-40"
                            >
                              {manualPublishEnabled ? <Rocket className="w-3 h-3" /> : <Lock className="w-3 h-3" />}
                              Publish Now
                            </button>
                          )}

                          {canRecover && (
                            <button
                              type="button"
                              onClick={() => handleRecoverJob(job.id)}
                              disabled={isRecovering || isRetrying}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-zinc-800 hover:bg-zinc-700 text-zinc-200 border border-zinc-700 text-[11px] font-semibold disabled:opacity-50"
                            >
                              <Clock className={`w-3 h-3 ${isRecovering ? 'animate-spin' : ''}`} />
                              {isRecovering ? 'Preparing...' : 'Recover & Prepare'}
                            </button>
                          )}

                          {canAutoRetry && !job.youtube_video_id && job.drive_file_id && (
                            <button
                              type="button"
                              onClick={() => handleAutomaticRetry(job.id, true)}
                              disabled={isRetrying || !publishEligible}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-600/20 hover:bg-rose-600/30 text-rose-300 border border-rose-500/30 text-[11px] font-semibold disabled:opacity-40"
                            >
                              <RotateCcw className={`w-3 h-3 ${isRetrying ? 'animate-spin' : ''}`} />
                              {isRetrying ? 'Processing...' : 'Manual Retry'}
                            </button>
                          )}
                        </div>
                      </details>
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

      {modalState && (
        <MetadataPublishModal
          target={modalState.target}
          initialMode={modalState.initialMode}
          isProduction={isProduction}
          manualPublishEnabled={manualPublishEnabled}
          onClose={() => setModalState(null)}
          onUpdated={(notice) => {
            if (notice) {
              setSubmissionFeedback({
                type: notice.type,
                message: notice.message,
              });
            }
            fetchJobs();
          }}
        />
      )}
    </div>
  );
}
