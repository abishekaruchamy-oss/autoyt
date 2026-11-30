'use client';

import React, { useEffect, useState } from 'react';
import {
  Sparkles,
  Rocket,
  ShieldCheck,
  ShieldAlert,
  RefreshCw,
  CheckCircle2,
  AlertTriangle,
  ExternalLink,
  HardDrive,
  Lock,
  Film,
  X,
} from 'lucide-react';
import { PublishingVisibility } from '@/types';
import { authFetch } from '@/lib/clientAuthFetch';
import { formatIstTimestamp } from '@/lib/utils';

export interface MetadataPreviewTarget {
  id: string;
  shortcode?: string | null;
  accountUsername: string;
  status: string;
  originalReelUrl: string;
  thumbnailUrl?: string | null;
  driveFileId?: string | null;
  driveFileUrl?: string | null;
  youtubeVideoId?: string | null;
  youtubeVideoUrl?: string | null;
  youtubePrivacyStatus?: string | null;
  rightsConfirmed: boolean;
  originalCaption?: string | null;
  aiYoutubeTitle?: string | null;
  aiYoutubeDescription?: string | null;
  aiHashtags?: string[];
  aiKeywords?: string[];
  aiYoutubeCategory?: string | null;
  aiModel?: string | null;
  aiGeneratedAt?: string | null;
  aiGenerationStatus?: string | null;
  aiOriginalityStatus?: string | null;
  aiOriginalityReason?: string | null;
  aiSimilarityScore?: number | null;
  publishingMode?: 'SCHEDULED' | 'MANUAL_IMMEDIATE' | null;
  errorDetails?: string | null;
}

interface MetadataPublishModalProps {
  target: MetadataPreviewTarget;
  initialMode?: 'preview' | 'confirm_publish';
  isProduction?: boolean;
  manualPublishEnabled?: boolean;
  onClose: () => void;
  onUpdated: (notice?: { type: 'success' | 'error' | 'warning'; message: string }) => void;
}

export function MetadataPublishModal({
  target,
  initialMode = 'preview',
  isProduction = false,
  manualPublishEnabled = false,
  onClose,
  onUpdated,
}: MetadataPublishModalProps) {
  const [item, setItem] = useState<MetadataPreviewTarget>(target);
  const [mode, setMode] = useState<'preview' | 'confirm_publish'>(initialMode);
  const [visibility, setVisibility] = useState<PublishingVisibility>(
    isProduction ? 'private' : 'private'
  );
  const [regenerating, setRegenerating] = useState(false);
  const [publishing, setPublishing] = useState(false);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'warning';
    message: string;
  } | null>(null);

  useEffect(() => {
    setItem(target);
    setMode(initialMode);
  }, [target, initialMode]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !regenerating && !publishing) {
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, regenerating, publishing]);

  const isPublished = Boolean(item.youtubeVideoId && item.status === 'COMPLETED');
  const hasDriveVideo = Boolean(item.driveFileId);
  const isManualAuthorized = Boolean(manualPublishEnabled);
  const hasValidatedMetadata =
    item.aiGenerationStatus === 'COMPLETED' &&
    item.aiOriginalityStatus === 'PASSED' &&
    Boolean(item.aiYoutubeTitle) &&
    Boolean(item.aiYoutubeDescription);

  const canPublishNow =
    isManualAuthorized && !isPublished && hasDriveVideo && hasValidatedMetadata && item.rightsConfirmed;

  const parseArray = (raw: unknown): string[] => {
    if (Array.isArray(raw)) return raw.map((v) => String(v));
    if (typeof raw === 'string') {
      try {
        const p = JSON.parse(raw);
        return Array.isArray(p) ? p.map((v) => String(v)) : [];
      } catch {
        return [];
      }
    }
    return [];
  };

  const syncFromApiJob = (apiJob: any) => {
    if (!apiJob) return;
    setItem((prev) => ({
      ...prev,
      status: apiJob.status ?? prev.status,
      driveFileId: apiJob.drive_file_id ?? prev.driveFileId,
      driveFileUrl: apiJob.drive_file_url ?? prev.driveFileUrl,
      youtubeVideoId: apiJob.youtube_video_id ?? prev.youtubeVideoId,
      youtubeVideoUrl: apiJob.youtube_video_url ?? prev.youtubeVideoUrl,
      youtubePrivacyStatus: apiJob.youtube_privacy_status ?? prev.youtubePrivacyStatus,
      rightsConfirmed:
        typeof apiJob.rights_confirmed === 'boolean'
          ? apiJob.rights_confirmed
          : prev.rightsConfirmed,
      originalCaption: apiJob.original_caption ?? apiJob.caption ?? prev.originalCaption,
      aiYoutubeTitle: apiJob.ai_youtube_title ?? prev.aiYoutubeTitle,
      aiYoutubeDescription: apiJob.ai_youtube_description ?? prev.aiYoutubeDescription,
      aiHashtags: parseArray(apiJob.ai_hashtags_json),
      aiKeywords: parseArray(apiJob.ai_keywords_json),
      aiYoutubeCategory: apiJob.ai_youtube_category ?? prev.aiYoutubeCategory,
      aiModel: apiJob.ai_model ?? prev.aiModel,
      aiGeneratedAt: apiJob.ai_generated_at ?? prev.aiGeneratedAt,
      aiGenerationStatus: apiJob.ai_generation_status ?? prev.aiGenerationStatus,
      aiOriginalityStatus: apiJob.ai_originality_status ?? prev.aiOriginalityStatus,
      aiOriginalityReason: apiJob.ai_originality_reason ?? null,
      aiSimilarityScore: apiJob.ai_similarity_score ?? prev.aiSimilarityScore,
      publishingMode: apiJob.publishing_mode ?? prev.publishingMode,
      errorDetails: apiJob.error_details ?? null,
    }));
  };

  const handleRegenerateMetadata = async () => {
    try {
      setRegenerating(true);
      setFeedback(null);
      const res = await authFetch(`/api/uploads/${item.id}/metadata/regenerate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (data.job) syncFromApiJob(data.job);

      if (res.ok && data.success) {
        setFeedback({
          type: 'success',
          message:
            data.message ||
            'Fresh original AI YouTube metadata generated and validated.',
        });
        onUpdated();
      } else {
        setFeedback({
          type: 'error',
          message:
            data.error ||
            'Gemini metadata generation or originality validation failed. Publishing remains held.',
        });
        onUpdated();
      }
    } catch {
      setFeedback({
        type: 'error',
        message: 'Network error communicating with Gemini metadata service.',
      });
    } finally {
      setRegenerating(false);
    }
  };

  const handleConfirmPublishNow = async () => {
    if (!canPublishNow || publishing) return;
    try {
      setPublishing(true);
      setFeedback(null);
      const effectiveVisibility = isProduction ? visibility : 'private';
      const res = await authFetch(`/api/uploads/${item.id}/publish-now`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          confirmed: true,
          visibility: effectiveVisibility,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (data.job) syncFromApiJob(data.job);

      if (res.ok && data.success) {
        const msg =
          data.message ||
          `Published immediately to YouTube (${data.youtube_video_id}).`;
        setFeedback({ type: 'success', message: msg });
        onUpdated({ type: 'success', message: msg });
      } else {
        const errMsg =
          data.error || 'Manual immediate publishing failed. Safe retry remains available.';
        setFeedback({ type: 'error', message: errMsg });
        onUpdated({ type: 'error', message: errMsg });
      }
    } catch {
      const msg = 'Network error while executing Manual Immediate Publishing.';
      setFeedback({ type: 'error', message: msg });
      onUpdated({ type: 'error', message: msg });
    } finally {
      setPublishing(false);
    }
  };

  const titleLen = (item.aiYoutubeTitle || '').length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="AI YouTube Metadata Preview and Publish Now"
      className="fixed inset-0 z-50 bg-black/80 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto"
    >
      <div className="bg-zinc-950 border border-zinc-800 rounded-3xl w-full max-w-3xl p-6 shadow-2xl space-y-5 my-auto max-h-[92vh] overflow-y-auto">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-zinc-800 pb-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <Sparkles className="w-4 h-4 text-cyan-400" />
              <h3 className="text-base sm:text-lg font-bold text-white">
                {mode === 'confirm_publish'
                  ? 'Final Confirmation — Manual Immediate Publish Now'
                  : 'AI YouTube Metadata Preview & Publishing'}
              </h3>
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-zinc-900 border border-zinc-700 text-zinc-300 font-mono">
                #{item.shortcode || item.id.slice(0, 8)}
              </span>
            </div>
            <p className="text-xs text-zinc-400">
              @{item.accountUsername} • Mode:{' '}
              <strong className="text-zinc-200">
                {item.publishingMode === 'MANUAL_IMMEDIATE'
                  ? 'Manual Immediate'
                  : item.publishingMode === 'SCHEDULED'
                  ? 'Automated Scheduled'
                  : 'Staged Ready'}
              </strong>{' '}
              • Automated schedule settings are never modified by Manual Publish Now.
            </p>
          </div>
          <button
            type="button"
            disabled={regenerating || publishing}
            onClick={onClose}
            aria-label="Close metadata modal"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-white hover:bg-zinc-900 disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {feedback && (
          <div
            role="status"
            className={`p-3.5 rounded-2xl border text-xs flex items-start gap-2.5 ${
              feedback.type === 'success'
                ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-200'
                : feedback.type === 'warning'
                ? 'bg-amber-500/10 border-amber-500/30 text-amber-200'
                : 'bg-rose-500/10 border-rose-500/30 text-rose-200'
            }`}
          >
            {feedback.type === 'success' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400 mt-0.5" />
            ) : (
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
            )}
            <div className="space-y-1">
              <p>{feedback.message}</p>
              {item.youtubeVideoUrl && (
                <a
                  href={item.youtubeVideoUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-semibold text-emerald-300 underline"
                >
                  Open Published YouTube Short ({item.youtubeVideoId})
                  <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
          </div>
        )}

        {/* Mode Switcher when eligible */}
        {!isPublished && hasDriveVideo && (
          <div className="flex items-center gap-2 bg-zinc-900/60 p-1.5 rounded-xl border border-zinc-800 w-fit text-xs">
            <button
              type="button"
              onClick={() => setMode('preview')}
              className={`px-3 py-1.5 rounded-lg font-semibold transition-colors ${
                mode === 'preview'
                  ? 'bg-cyan-500/20 text-cyan-200 border border-cyan-500/30'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              1. Metadata Preview &amp; Regenerate
            </button>
            <button
              type="button"
              onClick={() => setMode('confirm_publish')}
              className={`px-3 py-1.5 rounded-lg font-semibold transition-colors flex items-center gap-1.5 ${
                mode === 'confirm_publish'
                  ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-500/30'
                  : 'text-zinc-400 hover:text-zinc-200'
              }`}
            >
              <Rocket className="w-3.5 h-3.5" />
              <span>2. Final Publish Now Confirmation</span>
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-5 gap-4">
          {/* Left: Drive Video Preview & Guard Checklist */}
          <div className="md:col-span-2 space-y-3">
            <div className="rounded-2xl overflow-hidden bg-zinc-900 border border-zinc-800 aspect-[9/16] max-h-[360px] mx-auto flex items-center justify-center relative">
              {item.driveFileId ? (
                <video
                  src={`/api/uploads/${item.id}/preview`}
                  poster={item.thumbnailUrl || undefined}
                  controls
                  playsInline
                  preload="metadata"
                  className="w-full h-full object-contain bg-black"
                />
              ) : (
                <div className="p-4 text-center text-xs text-zinc-500 space-y-2">
                  <Film className="w-6 h-6 mx-auto text-zinc-600" />
                  <p>Archive video in Google Drive before generating metadata or previewing video.</p>
                </div>
              )}
            </div>

            {item.driveFileUrl && (
              <a
                href={item.driveFileUrl}
                target="_blank"
                rel="noreferrer"
                className="w-full px-3 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 text-xs text-cyan-300 font-medium flex items-center justify-center gap-1.5"
              >
                <HardDrive className="w-3.5 h-3.5" />
                <span>Inspect Drive Archive</span>
                <ExternalLink className="w-3 h-3" />
              </a>
            )}

            {/* Safety Guardrails */}
            <div className="p-3 rounded-2xl bg-zinc-900/70 border border-zinc-800 space-y-2 text-[11px]">
              <span className="font-bold uppercase tracking-wider text-zinc-400 block text-[10px]">
                Pre-Publish Safeguards
              </span>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Google Drive Archive</span>
                <span className={hasDriveVideo ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                  {hasDriveVideo ? 'Archived ✓' : 'Missing'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Gemini Generation</span>
                <span
                  className={
                    item.aiGenerationStatus === 'COMPLETED'
                      ? 'text-emerald-400 font-semibold'
                      : item.aiGenerationStatus === 'VALIDATION_FAILED' || item.aiGenerationStatus === 'FAILED'
                      ? 'text-rose-400 font-semibold'
                      : 'text-amber-300 font-semibold'
                  }
                >
                  {item.aiGenerationStatus || 'PENDING'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Originality Check</span>
                <span
                  className={
                    item.aiOriginalityStatus === 'PASSED'
                      ? 'text-emerald-400 font-semibold'
                      : item.aiOriginalityStatus === 'FAILED'
                      ? 'text-rose-400 font-semibold'
                      : 'text-amber-300 font-semibold'
                  }
                >
                  {item.aiOriginalityStatus || 'PENDING'}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400">Publishing Rights</span>
                <span className={item.rightsConfirmed ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
                  {item.rightsConfirmed ? 'Confirmed ✓' : 'Required'}
                </span>
              </div>
            </div>
          </div>

          {/* Right: Metadata Details & Controls */}
          <div className="md:col-span-3 space-y-3 text-xs">
            {/* Original Instagram Caption */}
            <div className="p-3 rounded-2xl bg-zinc-900/50 border border-zinc-800 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400">
                  Original Instagram Caption (Context Only)
                </span>
                <span className="text-[10px] text-zinc-500">Never published to YouTube</span>
              </div>
              <p className="text-zinc-300 whitespace-pre-wrap break-words max-h-20 overflow-y-auto">
                {item.originalCaption || 'No original Instagram caption recorded.'}
              </p>
            </div>

            {/* Generated Title */}
            <div className="p-3 rounded-2xl bg-zinc-900/80 border border-zinc-800 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[10px] font-bold uppercase tracking-wider text-cyan-300">
                  AI-Generated YouTube Title
                </span>
                <span
                  className={`text-[10px] font-mono ${
                    titleLen > 100 ? 'text-rose-400' : 'text-zinc-400'
                  }`}
                >
                  {titleLen}/100 chars
                </span>
              </div>
              <p className="text-sm font-bold text-white break-words">
                {item.aiYoutubeTitle || 'Not generated yet — click Generate AI Metadata'}
              </p>
            </div>

            {/* Generated Description */}
            <div className="p-3 rounded-2xl bg-zinc-900/80 border border-zinc-800 space-y-1">
              <span className="text-[10px] font-bold uppercase tracking-wider text-cyan-300 block">
                AI-Generated YouTube Description
              </span>
              <p className="text-zinc-200 whitespace-pre-wrap break-words max-h-28 overflow-y-auto">
                {item.aiYoutubeDescription || 'No AI description generated yet.'}
              </p>
            </div>

            {/* Hashtags, Keywords, Category & Model Telemetry */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="p-3 rounded-2xl bg-zinc-900/60 border border-zinc-800 space-y-1.5">
                <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block">
                  Hashtags (3–5)
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {item.aiHashtags && item.aiHashtags.length > 0 ? (
                    item.aiHashtags.map((tag) => (
                      <span
                        key={tag}
                        className="px-2 py-0.5 rounded-full bg-cyan-500/10 border border-cyan-500/20 text-cyan-300 text-[11px] font-medium"
                      >
                        {tag}
                      </span>
                    ))
                  ) : (
                    <span className="text-zinc-500">—</span>
                  )}
                </div>
              </div>

              <div className="p-3 rounded-2xl bg-zinc-900/60 border border-zinc-800 space-y-1.5">
                <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block">
                  Category &amp; Model
                </span>
                <p className="text-zinc-200 font-semibold">
                  {item.aiYoutubeCategory || 'Unassigned'}
                </p>
                <p className="text-[10px] text-zinc-400 font-mono">
                  {item.aiModel || 'gemini-3.8-flash'}
                  {item.aiGeneratedAt ? ` • ${formatIstTimestamp(item.aiGeneratedAt)}` : ''}
                </p>
              </div>
            </div>

            <div className="p-3 rounded-2xl bg-zinc-900/60 border border-zinc-800 space-y-1.5">
              <span className="text-[10px] font-bold uppercase tracking-wider text-zinc-400 block">
                Search Keywords
              </span>
              <p className="text-zinc-300 text-[11px] break-words">
                {item.aiKeywords && item.aiKeywords.length > 0
                  ? item.aiKeywords.join(', ')
                  : '—'}
              </p>
            </div>

            {(item.aiOriginalityReason || (!hasValidatedMetadata && item.errorDetails)) && (
              <div className="p-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-[11px] space-y-1">
                <span className="font-bold block">Validation / Hold Details</span>
                <p className="break-words">
                  {item.aiOriginalityReason || item.errorDetails}
                </p>
              </div>
            )}

            {!isPublished && !isManualAuthorized && (
              <div className="p-3 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-[11px] flex items-start gap-2">
                <Lock className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <span className="font-bold block">
                    Manual Publishing Authorization is LOCKED (OFF)
                  </span>
                  <span>
                    Server-enforced Manual Publish Now lock is active. Video preview and Gemini metadata regeneration still work, while live YouTube uploads remain blocked until authorized separately in Automation Controls.
                  </span>
                </div>
              </div>
            )}

            {/* Confirmation Visibility Selector (Step 2) */}
            {mode === 'confirm_publish' && !isPublished && (
              <div className="p-3.5 rounded-2xl bg-emerald-500/5 border border-emerald-500/25 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-bold text-emerald-300 flex items-center gap-1.5">
                    <ShieldCheck className="w-4 h-4" />
                    Selected YouTube Visibility
                  </span>
                  {!isProduction && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-500/15 border border-amber-500/30 text-amber-300 text-[10px] font-semibold">
                      <Lock className="w-3 h-3" />
                      Staging Lock: Private
                    </span>
                  )}
                </div>
                <select
                  aria-label="YouTube publishing visibility"
                  value={isProduction ? visibility : 'private'}
                  disabled={!isProduction || publishing}
                  onChange={(e) => setVisibility(e.target.value as PublishingVisibility)}
                  className="w-full bg-zinc-900 border border-zinc-700 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500 disabled:opacity-70"
                >
                  <option value="private">Private (Safe Preview / Staging Default)</option>
                  {isProduction && <option value="unlisted">Unlisted</option>}
                  {isProduction && <option value="public">Public (Live Shorts Feed)</option>}
                </select>
                <p className="text-[11px] text-zinc-400">
                  Manual Immediate Publishing uploads only this Reel using the validated AI metadata above. Automated schedule slots remain unchanged.
                </p>
              </div>
            )}
          </div>
        </div>

        {/* Footer Actions */}
        <div className="pt-3 border-t border-zinc-800 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {!isPublished && hasDriveVideo && (
              <button
                type="button"
                onClick={handleRegenerateMetadata}
                disabled={regenerating || publishing}
                className="px-3.5 py-2 rounded-xl bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-cyan-300 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${regenerating ? 'animate-spin' : ''}`} />
                <span>
                  {regenerating
                    ? 'Analyzing Video with Gemini...'
                    : item.aiYoutubeTitle
                    ? 'Regenerate Metadata'
                    : 'Generate AI Metadata'}
                </span>
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={regenerating || publishing}
              className="px-4 py-2 rounded-xl bg-zinc-800 hover:bg-zinc-700 text-white text-xs font-semibold disabled:opacity-50"
            >
              Close
            </button>

            {!isPublished && mode === 'preview' && (
              <button
                type="button"
                disabled={!canPublishNow || regenerating}
                onClick={() => setMode('confirm_publish')}
                title={
                  !isManualAuthorized
                    ? 'Manual Publishing Authorization is LOCKED (OFF) on the server'
                    : !canPublishNow
                    ? 'Requires Google Drive video, rights confirmation, and PASSED AI originality metadata'
                    : 'Proceed to final confirmation screen'
                }
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-semibold flex items-center gap-1.5 disabled:opacity-40"
              >
                {isManualAuthorized ? <Rocket className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                <span>{isManualAuthorized ? 'Publish Now' : 'Publish Locked (OFF)'}</span>
              </button>
            )}

            {!isPublished && mode === 'confirm_publish' && (
              <button
                type="button"
                disabled={!canPublishNow || publishing || regenerating}
                onClick={handleConfirmPublishNow}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 shadow-lg shadow-emerald-950/50 disabled:opacity-40"
              >
                <Rocket className={`w-3.5 h-3.5 ${publishing ? 'animate-pulse' : ''}`} />
                <span>
                  {publishing
                    ? 'Uploading to YouTube...'
                    : item.status === 'FAILED'
                    ? 'Retry Confirm & Publish Now'
                    : 'Confirm & Publish Now'}
                </span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
