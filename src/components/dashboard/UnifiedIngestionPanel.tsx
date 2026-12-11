'use client';

import React, { useMemo, useState } from 'react';
import Link from 'next/link';
import {
  Layers,
  HardDrive,
  Link2,
  Users,
  ShieldCheck,
  ShieldAlert,
  CopyCheck,
  AlertTriangle,
  RotateCw,
  DollarSign,
  ArrowUpRight,
  ExternalLink,
  Sparkles,
  Rocket,
  Clock,
  Lock,
} from 'lucide-react';
import {
  AutomationSettings,
  UnifiedIngestionOverview,
  UnifiedIngestionSourceType,
  UnifiedIngestionJob,
} from '@/types';
import {
  formatApifyUsd,
  formatRelativeTime,
  formatHumanReadableJobError,
  formatAcquisitionStatusLabel,
} from '@/lib/utils';
import { authFetch } from '@/lib/clientAuthFetch';
import {
  MetadataPreviewTarget,
  MetadataPublishModal,
} from '@/components/uploads/MetadataPublishModal';

interface UnifiedIngestionPanelProps {
  ingestion?: UnifiedIngestionOverview;
  automation?: AutomationSettings;
  isProduction?: boolean;
  onRefresh?: () => void;
  onNotice?: (notice: { type: 'success' | 'error' | 'warning'; message: string }) => void;
}

type SourceFilter = 'ALL' | UnifiedIngestionSourceType;

const SOURCE_BADGE_MAP: Record<
  UnifiedIngestionSourceType,
  { label: string; badgeClass: string }
> = {
  DRIVE_FIFO: {
    label: 'Drive FIFO',
    badgeClass: 'bg-cyan-500/10 text-cyan-300 border-cyan-500/20',
  },
  DIRECT_REEL_URL: {
    label: 'Direct URL',
    badgeClass: 'bg-rose-500/10 text-rose-300 border-rose-500/20',
  },
  PROFILE_MONITOR: {
    label: 'Profile Monitor',
    badgeClass: 'bg-purple-500/10 text-purple-300 border-purple-500/20',
  },
};

function getStageBadgeClass(job: UnifiedIngestionJob): string {
  switch (job.stage) {
    case 'PUBLISHED':
      return 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20';
    case 'READY_FOR_PUBLISHING':
    case 'VIDEO_ARCHIVED':
      return 'bg-cyan-500/10 text-cyan-300 border-cyan-500/20';
    case 'BLOCKED_OR_WAITING':
      return 'bg-amber-500/10 text-amber-300 border-amber-500/20';
    case 'FAILED':
    case 'AMBIGUOUS':
      return 'bg-rose-500/10 text-rose-300 border-rose-500/20';
    case 'SKIPPED':
      return 'bg-zinc-800 text-zinc-400 border-zinc-700';
    default:
      return 'bg-blue-500/10 text-blue-300 border-blue-500/20';
  }
}

export function UnifiedIngestionPanel({
  ingestion,
  automation,
  isProduction = false,
  onRefresh,
  onNotice,
}: UnifiedIngestionPanelProps) {
  const [sourceFilter, setSourceFilter] = useState<SourceFilter>('ALL');
  const [recoveringProfileId, setRecoveringProfileId] = useState<string | null>(null);
  const [recoveringJobId, setRecoveringJobId] = useState<string | null>(null);

  const handleRecoverJob = async (jobId: string) => {
    try {
      setRecoveringJobId(jobId);
      const res = await authFetch(`/api/uploads/${encodeURIComponent(jobId)}/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success) {
        onNotice?.({
          type: 'success',
          message: data.message || 'Recovered job to Google Drive & prepared metadata.',
        });
        onRefresh?.();
      } else {
        const readable = formatHumanReadableJobError(data.error || data.message);
        onNotice?.({
          type: 'error',
          message: readable.summary || data.error || data.message || 'Recovery failed.',
        });
      }
    } finally {
      setRecoveringJobId(null);
    }
  };
  const [modalState, setModalState] = useState<{
    target: MetadataPreviewTarget;
    initialMode: 'preview' | 'confirm_publish';
  } | null>(null);

  const handleRecoverProfile = async (
    profileId: string,
    action: 'LINK_APIFY_SOURCE' | 'MARK_PUBLIC'
  ) => {
    try {
      setRecoveringProfileId(profileId);
      const res = await authFetch(`/api/profiles/${encodeURIComponent(profileId)}/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, confirmedPublicPrivacy: action === 'MARK_PUBLIC' }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success) {
        onNotice?.({
          type: 'success',
          message: data.message || 'Profile ingestion recovery updated.',
        });
        onRefresh?.();
      } else {
        onNotice?.({
          type: 'error',
          message: data.error || 'Failed to update profile ingestion recovery.',
        });
      }
    } finally {
      setRecoveringProfileId(null);
    }
  };

  const manualPublishEnabled = Boolean(
    ingestion?.manualPublishing?.isEnabled ?? automation?.manual_publish_enabled
  );

  const toPreviewTarget = (job: UnifiedIngestionJob): MetadataPreviewTarget => ({
    id: job.id,
    shortcode: job.contentIdentifier,
    accountUsername: job.sourceIdentifier.replace(/^@/, '') || 'creator',
    status: job.acquisitionStatus,
    originalReelUrl: job.canonicalUrl || '',
    driveFileId: job.driveFileId,
    driveFileUrl: job.driveFileUrl,
    youtubeVideoId: job.youtubeVideoId,
    youtubeVideoUrl: job.youtubeVideoUrl,
    rightsConfirmed: job.rightsConfirmedExplicit ?? job.rightsConfirmed,
    rightsStatus: job.rightsStatus,
    rightsDecidedAt: job.rightsDecidedAt ?? null,
    rightsOperatorIdentity: job.rightsOperatorIdentity ?? null,
    rightsEvidence: job.rightsEvidence ?? null,
    publishingEligible: job.publishingEligible,
    publishingBlockers: job.publishingBlockers,
    originalCaption: job.originalCaption ?? job.titleOrCaption ?? null,
    aiYoutubeTitle: job.aiYoutubeTitle ?? null,
    aiYoutubeDescription: job.aiYoutubeDescription ?? null,
    aiHashtags: job.aiHashtags || [],
    aiKeywords: job.aiKeywords || [],
    aiYoutubeCategory: job.aiYoutubeCategory ?? null,
    aiModel: job.aiModel ?? null,
    aiGeneratedAt: job.aiGeneratedAt ?? null,
    aiGenerationStatus: job.aiGenerationStatus ?? null,
    aiOriginalityStatus: job.aiOriginalityStatus ?? null,
    aiOriginalityReason: job.aiOriginalityReason ?? null,
    publishingMode: job.publishingMode ?? null,
    errorDetails: job.failureReason,
  });

  const filteredJobs = useMemo(() => {
    if (!ingestion?.jobs) return [];
    if (sourceFilter === 'ALL') return ingestion.jobs.slice(0, 12);
    return ingestion.jobs.filter((j) => j.sourceType === sourceFilter).slice(0, 12);
  }, [ingestion, sourceFilter]);

  if (!ingestion) {
    return null;
  }

  const { sources, stages, duplicates, failuresAndRetries, rights, apifyBudget } = ingestion;

  return (
    <section
      aria-label="Unified Multi-Source Ingestion Overview"
      className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 sm:p-6 space-y-6"
    >
      {/* Panel Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-800 pb-4">
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-gradient-to-tr from-cyan-500/20 to-rose-500/20 border border-cyan-500/30 flex items-center justify-center text-cyan-300 shrink-0">
            <Layers className="w-4 h-4" />
          </div>
          <div>
            <h2 className="text-base sm:text-lg font-bold text-white">
              Unified Multi-Source Ingestion
            </h2>
            <p className="text-xs text-zinc-400">
              Live normalized state across Google Drive FIFO, Direct Reel URLs, and Public Profile Monitoring.
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-[11px]">
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              rights.standingActive
                ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20'
                : 'bg-amber-500/10 text-amber-300 border-amber-500/20'
            }`}
          >
            {rights.standingActive ? (
              <ShieldCheck className="w-3.5 h-3.5" />
            ) : (
              <ShieldAlert className="w-3.5 h-3.5" />
            )}
            Rights:{' '}
            {rights.standingActive
              ? `Confirmed (v${rights.policyVersion || '1.0.0'})`
              : 'Confirmation Required'}
          </span>
          <span
            className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border font-semibold ${
              apifyBudget.budgetExhausted
                ? 'bg-rose-500/10 text-rose-300 border-rose-500/20'
                : 'bg-zinc-800 text-zinc-200 border-zinc-700'
            }`}
          >
            <DollarSign className="w-3.5 h-3.5 text-emerald-400" />
            Apify: {formatApifyUsd(apifyBudget.monthlySpentUsd)} / ${apifyBudget.hardMonthlyCeilingUsd.toFixed(2)}
            {' • '}
            <span className="text-emerald-300">
              {formatApifyUsd(apifyBudget.monthlyRemainingUsd)} left
            </span>
          </span>
        </div>
      </div>

      {/* Publishing Modes Separation Strip */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
        <div className="p-3.5 rounded-xl bg-zinc-950/70 border border-zinc-800 space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-white flex items-center gap-1.5">
              <Clock className="w-3.5 h-3.5 text-cyan-400" />
              Automated Publishing
            </span>
            <span
              className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${
                (ingestion.publishingSchedule?.isEnabled ?? automation?.is_enabled)
                  ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20'
                  : 'bg-amber-500/10 text-amber-300 border-amber-500/20'
              }`}
            >
              {(ingestion.publishingSchedule?.isEnabled ?? automation?.is_enabled)
                ? `Schedule Active (${(ingestion.publishingSchedule?.slots || ['12:00', '18:30']).join(', ')})`
                : 'Schedule Paused'}
            </span>
          </div>
          <p className="text-[11px] text-zinc-400">
            Publishes eligible Drive-backed Reels automatically during configured schedule slots using validated Gemini metadata.
          </p>
        </div>
        <div
          className={`p-3.5 rounded-xl border space-y-1 ${
            manualPublishEnabled
              ? 'bg-emerald-500/5 border-emerald-500/20'
              : 'bg-zinc-950/70 border-zinc-800'
          }`}
        >
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <span
              className={`font-bold flex items-center gap-1.5 ${
                manualPublishEnabled ? 'text-emerald-300' : 'text-zinc-200'
              }`}
            >
              <Rocket
                className={`w-3.5 h-3.5 ${
                  manualPublishEnabled ? 'text-emerald-400' : 'text-zinc-400'
                }`}
              />
              Manual Immediate Publishing (Publish Now)
            </span>
            <div className="flex items-center gap-1.5">
              <span
                className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border inline-flex items-center gap-1 ${
                  manualPublishEnabled
                    ? 'bg-emerald-500/15 text-emerald-200 border-emerald-500/30'
                    : 'bg-rose-500/10 text-rose-300 border-rose-500/30'
                }`}
              >
                <Lock className="w-2.5 h-2.5" />
                {manualPublishEnabled ? 'Authorized' : 'Manual Lock: OFF'}
              </span>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-900 text-zinc-300 border border-zinc-700">
                Schedule Independent
              </span>
            </div>
          </div>
          <p className="text-[11px] text-zinc-400">
            {manualPublishEnabled
              ? 'Select any eligible Reel below or in Upload History to preview AI metadata, confirm visibility, and publish immediately without altering the schedule.'
              : 'Manual Publish Now is locked OFF on the server. AI Metadata preview & Gemini regeneration remain active without allowing live YouTube uploads.'}{' '}
            <Link href="/automation" className="text-cyan-300 hover:underline font-medium">
              Automation Controls →
            </Link>
          </p>
        </div>
      </div>

      {/* 3 Independent Ingestion Sources */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Source 1: Drive FIFO */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <HardDrive className="w-4 h-4 text-cyan-400" />
              <span className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                Drive FIFO Queue
              </span>
            </div>
            <span
              className={`text-[10px] px-2 py-0.5 rounded-full border font-semibold ${
                sources.driveFifo.connected
                  ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20'
                  : 'bg-amber-500/10 text-amber-300 border-amber-500/20'
              }`}
            >
              {sources.driveFifo.connected ? 'Drive Connected' : 'Drive Disconnected'}
            </span>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-white block">{sources.driveFifo.pending}</span>
              <span className="text-[10px] text-zinc-400">Pending</span>
            </div>
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-emerald-400 block">{sources.driveFifo.published}</span>
              <span className="text-[10px] text-zinc-400">Published</span>
            </div>
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-rose-400 block">
                {sources.driveFifo.failed + sources.driveFifo.skipped}
              </span>
              <span className="text-[10px] text-zinc-400">Fail / Skip</span>
            </div>
          </div>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 pt-1">
            <span className="truncate">Folder: {sources.driveFifo.folderName}</span>
            <span className="shrink-0">Total: {sources.driveFifo.total}</span>
          </div>
        </div>

        {/* Source 2: Direct Reel URL Submissions */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Link2 className="w-4 h-4 text-rose-400" />
              <span className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                Direct Reel URLs
              </span>
            </div>
            <Link
              href="/submit-reel"
              className="text-[11px] text-rose-400 hover:text-rose-300 inline-flex items-center gap-0.5 font-medium"
            >
              Submit <ArrowUpRight className="w-3 h-3" />
            </Link>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-cyan-300 block">
                {sources.directUrl.archivedInDrive + sources.directUrl.acceptedOrResolving}
              </span>
              <span className="text-[10px] text-zinc-400">In Pipeline</span>
            </div>
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-amber-300 block">{sources.directUrl.waitingMedia}</span>
              <span className="text-[10px] text-zinc-400">Awaiting Media</span>
            </div>
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-emerald-400 block">{sources.directUrl.published}</span>
              <span className="text-[10px] text-zinc-400">Published</span>
            </div>
          </div>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 pt-1">
            <span>Ready: {sources.directUrl.readyForPublishing}</span>
            <span>Failed: {sources.directUrl.failed} • Total: {sources.directUrl.total}</span>
          </div>
        </div>

        {/* Source 3: Monitored Instagram Profiles */}
        <div className="bg-zinc-950/70 border border-zinc-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Users className="w-4 h-4 text-purple-400" />
              <span className="text-xs font-bold uppercase tracking-wider text-zinc-300">
                Profile Monitoring
              </span>
            </div>
            <Link
              href="/profiles"
              className="text-[11px] text-purple-400 hover:text-purple-300 inline-flex items-center gap-0.5 font-medium"
            >
              Manage <ArrowUpRight className="w-3 h-3" />
            </Link>
          </div>
          <div className="grid grid-cols-3 gap-2 text-center">
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-emerald-400 block">
                {sources.profileMonitoring.activeProfiles}
              </span>
              <span className="text-[10px] text-zinc-400">Active</span>
            </div>
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-zinc-300 block">
                {sources.profileMonitoring.pausedProfiles + sources.profileMonitoring.pausedSources}
              </span>
              <span className="text-[10px] text-zinc-400">Paused</span>
            </div>
            <div className="p-2 rounded-lg bg-zinc-900 border border-zinc-800/80">
              <span className="text-lg font-bold text-purple-300 block">
                {sources.profileMonitoring.totalReelsDiscovered}
              </span>
              <span className="text-[10px] text-zinc-400">Discovered</span>
            </div>
          </div>
          <div className="flex items-center justify-between text-[11px] text-zinc-400 pt-1">
            <span>
              Sources: {sources.profileMonitoring.enabledSources}/{sources.profileMonitoring.configuredSources} on
              {sources.profileMonitoring.restrictedOrErrorProfiles > 0
                ? ` · Restricted/Gated: ${sources.profileMonitoring.restrictedOrErrorProfiles}`
                : ''}
            </span>
            <span>
              {sources.profileMonitoring.apifyConnected ? 'Apify Configured' : 'Apify Idle'}
            </span>
          </div>
          {sources.profileMonitoring.profiles && sources.profileMonitoring.profiles.length > 0 && (
            <div className="mt-2 pt-2 border-t border-zinc-800/70 space-y-2">
              {sources.profileMonitoring.profiles.slice(0, 4).map((prof) => (
                <div
                  key={prof.id}
                  className="p-2 rounded-lg bg-zinc-950/70 border border-zinc-800/80 text-[10px] space-y-1"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-zinc-200">@{prof.username}</span>
                    <span
                      className={`font-mono ${
                        prof.providerAccessStatus === 'APIFY_FALLBACK_ACTIVE' ||
                        prof.providerAccessStatus === 'ACCESSIBLE'
                          ? 'text-emerald-300'
                          : 'text-amber-300'
                      }`}
                    >
                      {prof.providerAccessStatus}
                    </span>
                  </div>
                  <div className="text-zinc-400 flex flex-wrap gap-x-2 gap-y-0.5">
                    <span>
                      Account:{' '}
                      <strong className="text-zinc-200">
                        {prof.accountPrivacy === 'PUBLIC'
                          ? `Public${prof.privacySource === 'OPERATOR_CONFIRMED' ? ' (Operator Confirmed)' : ''}`
                          : prof.accountPrivacy}
                      </strong>
                    </span>
                    <span>
                      Provider: <strong className="text-zinc-200">{prof.currentProvider || 'public_html'}</strong>
                    </span>
                    <span>
                      Fallback:{' '}
                      <strong className="text-cyan-300">
                        {prof.linkedInstagramSourceId ? 'Apify linked' : 'Apify eligible, budget-capped'}
                      </strong>
                    </span>
                  </div>
                  <div className="text-zinc-500 flex flex-wrap gap-x-2 gap-y-0.5">
                    <span>
                      Attempted: {prof.lastAttemptedCheckAt ? formatRelativeTime(prof.lastAttemptedCheckAt) : 'Never'}
                    </span>
                    <span>
                      Succeeded: {prof.lastSuccessfulCheckAt ? formatRelativeTime(prof.lastSuccessfulCheckAt) : 'Never'}
                    </span>
                    {prof.nextRetryAt && (
                      <span className="text-amber-300">
                        Next retry: {formatRelativeTime(prof.nextRetryAt)}
                      </span>
                    )}
                  </div>
                  {prof.lastProviderError && (
                    <div className="text-amber-300/90 break-words">
                      Status note: {formatHumanReadableJobError(prof.lastProviderError).summary}
                    </div>
                  )}
                  <div className="flex items-center gap-1.5 pt-0.5">
                    {prof.accountPrivacy !== 'PUBLIC' && (
                      <button
                        type="button"
                        disabled={recoveringProfileId === prof.id}
                        onClick={() => handleRecoverProfile(prof.id, 'MARK_PUBLIC')}
                        className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-emerald-300 hover:bg-zinc-800 disabled:opacity-50"
                      >
                        Mark Public
                      </button>
                    )}
                    {!prof.linkedInstagramSourceId && (
                      <button
                        type="button"
                        disabled={recoveringProfileId === prof.id}
                        onClick={() => handleRecoverProfile(prof.id, 'LINK_APIFY_SOURCE')}
                        className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-cyan-300 hover:bg-zinc-800 disabled:opacity-50"
                      >
                        Link Apify Source (Paused)
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* Stage Breakdown & Guardrail Telemetry Row */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Processing Stages */}
        <div className="lg:col-span-7 bg-zinc-950/60 border border-zinc-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold uppercase tracking-wider text-zinc-300">
              Processing Stages
            </span>
            <span className="text-zinc-400">Honest Pipeline Progression</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-center">
            {[
              { label: 'Accepted', value: stages.urlAccepted, color: 'text-zinc-200' },
              { label: 'Metadata', value: stages.metadataExtracted, color: 'text-blue-300' },
              { label: 'Retrieved', value: stages.mediaRetrieved, color: 'text-indigo-300' },
              {
                label: 'Drive Staged',
                value: stages.videoArchived + stages.readyForPublishing,
                color: 'text-cyan-300',
              },
              { label: 'Published', value: stages.published, color: 'text-emerald-400' },
            ].map((st) => (
              <div key={st.label} className="p-2 rounded-lg bg-zinc-900 border border-zinc-800">
                <span className={`text-base font-bold block ${st.color}`}>{st.value}</span>
                <span className="text-[10px] text-zinc-400">{st.label}</span>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px] text-zinc-400">
            <span className="inline-flex items-center gap-1 text-amber-300">
              <CopyCheck className="w-3.5 h-3.5" />
              Duplicates Blocked: <strong className="text-white">{duplicates.totalDetected}</strong>
            </span>
            <span className="inline-flex items-center gap-1 text-rose-300">
              <AlertTriangle className="w-3.5 h-3.5" />
              Failed: <strong className="text-white">{failuresAndRetries.failedCount}</strong>
            </span>
            <span className="inline-flex items-center gap-1 text-cyan-300">
              <RotateCw className="w-3.5 h-3.5" />
              Retries Active: <strong className="text-white">{failuresAndRetries.retryingCount}</strong>
            </span>
            <span className="text-zinc-400">
              Waiting Media: <strong className="text-white">{failuresAndRetries.awaitingMediaCount}</strong>
            </span>
          </div>
        </div>

        {/* Apify Budget & Rights Compliance Card */}
        <div className="lg:col-span-5 bg-zinc-950/60 border border-zinc-800 rounded-xl p-4 space-y-3">
          <div className="flex items-center justify-between text-xs">
            <span className="font-bold uppercase tracking-wider text-zinc-300">
              Apify Budget &amp; Compliance
            </span>
            <Link href="/settings" className="text-cyan-400 hover:underline font-medium">
              Configure
            </Link>
          </div>
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="text-zinc-400">
                Spent this month:{' '}
                <strong className="text-white">{formatApifyUsd(apifyBudget.monthlySpentUsd)}</strong>
              </span>
              <span className="text-emerald-300 font-semibold">
                Remaining: {formatApifyUsd(apifyBudget.monthlyRemainingUsd)} / $
                {apifyBudget.hardMonthlyCeilingUsd.toFixed(2)}
              </span>
            </div>
            <div className="w-full h-2 rounded-full bg-zinc-800 overflow-hidden">
              <div
                className={`h-full rounded-full transition-all duration-500 ${
                  apifyBudget.percentageUsed >= 90
                    ? 'bg-rose-500'
                    : apifyBudget.percentageUsed >= 60
                    ? 'bg-amber-400'
                    : 'bg-emerald-500'
                }`}
                style={{ width: `${Math.min(100, apifyBudget.percentageUsed)}%` }}
              />
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 text-[11px] text-zinc-400 pt-1 border-t border-zinc-800/80">
            <span>
              Rights Confirmed Jobs:{' '}
              <strong className="text-emerald-300">{rights.confirmedJobsCount}</strong>
              {(() => {
                const activeWaiting = rights.waitingAuthorizationJobsCount ?? 0;
                const catalogBacklog = rights.sourceAuthorizedBacklogCount ?? 0;
                const legacyUnconfirmed =
                  rights.legacyUnconfirmedJobsCount ?? rights.unconfirmedJobsCount;
                const parts: string[] = [];
                if (activeWaiting > 0) parts.push(`${activeWaiting} awaiting auth`);
                if (catalogBacklog > 0) parts.push(`${catalogBacklog} source-authorized backlog`);
                if (legacyUnconfirmed > 0) parts.push(`${legacyUnconfirmed} legacy pre-11K`);
                return parts.length > 0 ? ` (${parts.join(', ')})` : '';
              })()}
            </span>
            <span className="shrink-0">Accounts: {apifyBudget.activeAccountsCount}</span>
          </div>
        </div>
      </div>

      {/* Normalized Cross-Source Job Feed */}
      <div className="space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h3 className="text-xs font-bold uppercase tracking-wider text-zinc-300">
            Recent Normalized Ingestion Jobs ({filteredJobs.length})
          </h3>
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter ingestion source">
            {(
              [
                { key: 'ALL', label: 'All Sources' },
                { key: 'DRIVE_FIFO', label: 'Drive FIFO' },
                { key: 'DIRECT_REEL_URL', label: 'Direct URL' },
                { key: 'PROFILE_MONITOR', label: 'Profile Monitor' },
              ] as ReadonlyArray<{ key: SourceFilter; label: string }>
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setSourceFilter(tab.key)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-medium border transition-colors ${
                  sourceFilter === tab.key
                    ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30'
                    : 'bg-zinc-900 text-zinc-400 border-zinc-800 hover:text-zinc-200'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        {filteredJobs.length === 0 ? (
          <div className="p-4 rounded-xl bg-zinc-950/60 border border-zinc-800 text-center text-xs text-zinc-500">
            No ingestion jobs recorded for this source filter yet.
          </div>
        ) : (
          <div className="space-y-2">
            {filteredJobs.map((job) => {
              const srcMeta = SOURCE_BADGE_MAP[job.sourceType];
              return (
                <div
                  key={`${job.sourceType}-${job.id}`}
                  className="p-3 rounded-xl bg-zinc-950/70 border border-zinc-800/90 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                >
                  <div className="min-w-0 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${srcMeta.badgeClass}`}
                      >
                        {srcMeta.label}
                      </span>
                      <span
                        className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border ${getStageBadgeClass(job)}`}
                      >
                        {job.isCatalogBacklog ? 'QUEUED BACKLOG' : job.stage.replace(/_/g, ' ')}
                      </span>
                      <span className="font-mono text-[11px] text-white truncate max-w-[180px]">
                        {job.contentIdentifier}
                      </span>
                      {job.resolvedProvider && (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-300 text-[10px]">
                          {job.resolvedProvider}
                        </span>
                      )}
                      {job.rightsStatus === 'RIGHTS_CONFIRMED' ||
                      (job.rightsConfirmed && job.rightsStatus !== 'RIGHTS_REJECTED') ? (
                        <span className="text-[10px] text-emerald-400 font-medium">
                          ✓ Rights Confirmed
                        </span>
                      ) : job.sourceAuthorized && job.stage !== 'FAILED' ? (
                        <span className="text-[10px] text-cyan-300 font-medium">
                          ✓ Source Authorized (Auto-Confirmed On Run)
                        </span>
                      ) : job.rightsStatus === 'RIGHTS_REJECTED' ? (
                        <span className="text-[10px] text-rose-400 font-medium">
                          ✕ Rights Rejected
                        </span>
                      ) : (
                        <span className="text-[10px] text-amber-300 font-medium">
                          ⏳ Pending Rights Review
                        </span>
                      )}
                      {job.aiOriginalityStatus === 'PASSED' ? (
                        <span className="px-1.5 py-0.5 rounded bg-cyan-500/10 border border-cyan-500/20 text-cyan-300 text-[10px] font-semibold">
                          AI Verified
                        </span>
                      ) : (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-900 border border-zinc-700 text-zinc-400 text-[10px]">
                          AI: {job.aiGenerationStatus || 'PENDING'} / {job.aiOriginalityStatus || 'PENDING'}
                        </span>
                      )}
                      {job.publishingEligible === false &&
                        job.stage !== 'PUBLISHED' &&
                        job.publishingBlockers &&
                        job.publishingBlockers.length > 0 && (
                          <span className="text-[10px] text-amber-300">
                            Blocked: {job.publishingBlockers[0]}
                          </span>
                        )}
                      {job.aiOriginalityStatus === 'FAILED' && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-500/10 border border-rose-500/20 text-rose-300 text-[10px] font-semibold">
                          Metadata Held
                        </span>
                      )}
                      {job.publishingMode && (
                        <span className="px-1.5 py-0.5 rounded bg-zinc-800 border border-zinc-700 text-zinc-300 text-[10px] font-medium">
                          {job.publishingMode === 'MANUAL_IMMEDIATE' ? 'Manual Immediate' : 'Scheduled Auto'}
                        </span>
                      )}
                      {job.retryCount > 0 && job.stage !== 'PUBLISHED' && (
                        <span className="text-[10px] text-amber-300 font-mono">
                          Retries: {job.retryCount}/{job.maxRetries}
                        </span>
                      )}
                    </div>
                    {job.aiYoutubeTitle && (
                      <p className="text-[11px] text-zinc-200 font-medium truncate">
                        YouTube: {job.aiYoutubeTitle}
                      </p>
                    )}
                    <p className="text-[11px] text-zinc-400 truncate">
                      {formatAcquisitionStatusLabel(job.acquisitionStatus)} •{' '}
                      {formatRelativeTime(job.updatedAt || job.submittedAt)}
                      {job.fallbackTriggered
                        ? ` • Fallback after ${formatAcquisitionStatusLabel(job.primaryFailureStatus || 'LOGIN_GATED')}${
                            typeof job.fallbackCostUsd === 'number' ? ` ($${job.fallbackCostUsd.toFixed(3)})` : ''
                          }`
                        : ''}
                      {job.nextRetryAt ? ` • Next retry: ${formatRelativeTime(job.nextRetryAt)}` : ''}
                    </p>
                    <div className="flex flex-wrap items-center gap-1 pt-0.5 text-[9px]">
                      {[
                        { label: 'URL', ok: true },
                        { label: 'Rights', ok: job.rightsConfirmed },
                        { label: 'Media', ok: Boolean(job.driveFileId || job.stage === 'MEDIA_RETRIEVED' || job.stage === 'READY_FOR_PUBLISHING' || job.stage === 'PUBLISHED') },
                        { label: 'Drive', ok: Boolean(job.driveFileId) },
                        { label: 'Metadata', ok: job.aiOriginalityStatus === 'PASSED' },
                        { label: 'Uploaded', ok: Boolean(job.youtubeVideoId) },
                      ].map((step) => (
                        <span
                          key={step.label}
                          className={`px-1.5 py-0.5 rounded border ${
                            step.ok
                              ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-300'
                              : 'bg-zinc-900 border-zinc-800 text-zinc-500'
                          }`}
                        >
                          {step.ok ? '✓ ' : ''}
                          {step.label}
                        </span>
                      ))}
                    </div>
                    {job.failureReason && (() => {
                      const readable = formatHumanReadableJobError(job.failureReason);
                      return (
                        <div className="text-[11px] text-amber-200 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2 py-1 break-words">
                          <span>{readable.summary}</span>
                          {readable.recoveryAction && (
                            <span className="block text-[10px] text-amber-300/90">
                              Next: {readable.recoveryAction}
                            </span>
                          )}
                        </div>
                      );
                    })()}
                  </div>

                  <div className="flex flex-wrap items-center gap-2 shrink-0 text-[11px]">
                    {job.sourceType !== 'DRIVE_FIFO' &&
                      !job.driveFileId &&
                      !job.youtubeVideoId && (
                        <button
                          type="button"
                          disabled={recoveringJobId === job.id}
                          onClick={() => handleRecoverJob(job.id)}
                          className="inline-flex items-center gap-1 px-2 py-1 rounded bg-zinc-800 border border-zinc-700 text-zinc-200 hover:bg-zinc-700 font-medium disabled:opacity-50"
                        >
                          <RotateCw className={`w-2.5 h-2.5 ${recoveringJobId === job.id ? 'animate-spin' : ''}`} />
                          {recoveringJobId === job.id ? 'Recovering...' : 'Recover'}
                        </button>
                      )}
                    {job.sourceType !== 'DRIVE_FIFO' && (
                      <button
                        type="button"
                        onClick={() =>
                          setModalState({
                            target: toPreviewTarget(job),
                            initialMode: 'preview',
                          })
                        }
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-cyan-500/10 border border-cyan-500/25 text-cyan-300 hover:bg-cyan-500/20 font-medium"
                      >
                        <Sparkles className="w-2.5 h-2.5" />
                        Metadata
                      </button>
                    )}
                    {job.sourceType !== 'DRIVE_FIFO' &&
                      Boolean(job.driveFileId) &&
                      !job.youtubeVideoId && (
                        <button
                          type="button"
                          disabled={!manualPublishEnabled || job.publishingEligible === false}
                          title={
                            job.publishingEligible === false
                              ? `Blocked: ${(job.publishingBlockers || ['Per-Reel rights or AI check required']).join('; ')}`
                              : !manualPublishEnabled
                              ? 'Manual Publishing Authorization is LOCKED (OFF) on the server'
                              : 'Manual Immediate Publishing without modifying schedule'
                          }
                          onClick={() =>
                            setModalState({
                              target: toPreviewTarget(job),
                              initialMode: 'confirm_publish',
                            })
                          }
                          className={`inline-flex items-center gap-1 px-2 py-1 rounded border font-semibold ${
                            manualPublishEnabled
                              ? 'bg-emerald-600/20 border-emerald-500/35 text-emerald-300 hover:bg-emerald-600/30'
                              : 'bg-zinc-900 border-zinc-800 text-zinc-500 cursor-not-allowed opacity-60'
                          }`}
                        >
                          {manualPublishEnabled ? (
                            <Rocket className="w-2.5 h-2.5" />
                          ) : (
                            <Lock className="w-2.5 h-2.5" />
                          )}
                          {manualPublishEnabled ? 'Publish Now' : 'Publish Locked'}
                        </button>
                      )}
                    {job.driveFileUrl && (
                      <a
                        href={job.driveFileUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-zinc-900 border border-zinc-700 text-cyan-300 hover:bg-zinc-800"
                      >
                        Drive <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    )}
                    {job.youtubeVideoUrl && (
                      <a
                        href={job.youtubeVideoUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 px-2 py-1 rounded bg-zinc-900 border border-zinc-700 text-emerald-300 hover:bg-zinc-800"
                      >
                        Short <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {modalState && (
        <MetadataPublishModal
          target={modalState.target}
          initialMode={modalState.initialMode}
          isProduction={isProduction}
          manualPublishEnabled={manualPublishEnabled}
          onClose={() => setModalState(null)}
          onUpdated={(notice) => {
            if (notice) onNotice?.(notice);
            onRefresh?.();
          }}
        />
      )}
    </section>
  );
}
