'use client';

import React, { useState, useEffect, useCallback, useMemo } from 'react';
import Link from 'next/link';
import {
  Compass,
  Film,
  Calendar,
  CheckCircle2,
  AlertCircle,
  Clock,
  Play,
  Pause,
  RefreshCw,
  ExternalLink,
  ShieldCheck,
  Radio,
  ArrowRight,
  TrendingUp,
  AlertTriangle,
  HardDrive,
  FileCode,
  RotateCcw,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import {
  BackfillProfile,
  BackfillReel,
  BackfillCheckpoint,
  BackfillProviderHealth,
  BackfillDashboardSummary,
} from '@/types/backfill';

export default function BackfillDashboardPage() {
  const [profileUrl, setProfileUrl] = useState('');
  const [confirmedRights, setConfirmedRights] = useState(false);
  const [manifestJson, setManifestJson] = useState('');
  const [manifestUrl, setManifestUrl] = useState('');
  const [directVideoUrl, setDirectVideoUrl] = useState('');
  const [driveFolderId, setDriveFolderId] = useState('');
  const [exportJson, setExportJson] = useState('');
  const [exportUrl, setExportUrl] = useState('');
  const [activeSourceTab, setActiveSourceTab] = useState<'auto' | 'media' | 'drive' | 'export' | 'manifest' | 'web'>('auto');
  const [showManifestInput, setShowManifestInput] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [processingBatch, setProcessingBatch] = useState(false);
  const [checkingNew, setCheckingNew] = useState(false);
  const [attachingManifest, setAttachingManifest] = useState(false);
  const [retryingReelId, setRetryingReelId] = useState<string | null>(null);
  const [loadingSummary, setLoadingSummary] = useState(true);

  const [summary, setSummary] = useState<BackfillDashboardSummary | null>(null);
  const [feedback, setFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);

  // Client-side validation preview
  const validatedUsername = useMemo(() => {
    if (!profileUrl.trim()) return null;
    const match = profileUrl.match(/(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})/i);
    return match && match[1] ? match[1].toLowerCase() : null;
  }, [profileUrl]);

  const loadSummary = useCallback(async () => {
    try {
      setLoadingSummary(true);
      const res = await fetchJsonWithTimeout<{ success: boolean } & BackfillDashboardSummary>(
        '/api/backfill/status'
      );
      if (res.ok && res.data?.success) {
        setSummary(res.data);
      }
    } catch (err) {
      console.error('Failed to load backfill summary:', err);
    } finally {
      setLoadingSummary(false);
    }
  }, []);

  useEffect(() => {
    loadSummary();
    const timer = setInterval(loadSummary, 30000);
    return () => clearInterval(timer);
  }, [loadSummary]);

  const handleSubmitProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validatedUsername) {
      setFeedback({ type: 'error', message: 'Please enter a valid Instagram profile URL.' });
      return;
    }
    if (!confirmedRights) {
      setFeedback({
        type: 'error',
        message: 'Compliance requirement: You must confirm distribution rights before submitting.',
      });
      return;
    }

    try {
      setSubmitting(true);
      setFeedback({ type: 'info', message: `Discovering Reels for @${validatedUsername}...` });

      const res = await fetchJsonWithTimeout<{
        success: boolean;
        profile?: BackfillProfile;
        inventoryCount?: number;
        error?: string;
      }>('/api/backfill/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileUrl,
          confirmedRights: true,
          directVideoUrl: directVideoUrl.trim() || undefined,
          driveFolderId: driveFolderId.trim() || undefined,
          exportJson: exportJson.trim() || undefined,
          exportUrl: exportUrl.trim() || undefined,
          manifestJson: manifestJson.trim() || undefined,
          manifestUrl: manifestUrl.trim() || undefined,
          sourceSelectionStrategy:
            activeSourceTab === 'media'
              ? 'CREATOR_ORIGINAL_MEDIA'
              : activeSourceTab === 'drive'
              ? 'GOOGLE_DRIVE_CONTENT'
              : activeSourceTab === 'export'
              ? 'INSTAGRAM_EXPORT'
              : activeSourceTab === 'manifest'
              ? 'CREATOR_MANIFEST'
              : activeSourceTab === 'web'
              ? 'PUBLIC_PROFILE'
              : 'AUTOMATIC_FALLBACK',
        }),
      });

      if (res.ok && res.data?.success) {
        setFeedback({
          type: 'success',
          message: `Successfully indexed ${res.data.inventoryCount || 0} Reels from @${validatedUsername}! Historical backfill queue established.`,
        });
        setProfileUrl('');
        setManifestJson('');
        setManifestUrl('');
        setDirectVideoUrl('');
        setDriveFolderId('');
        setExportJson('');
        setExportUrl('');
        loadSummary();
      } else {
        setFeedback({
          type: 'error',
          message: res.data?.error || 'Failed to submit profile for backfill.',
        });
        loadSummary();
      }
    } catch (err) {
      setFeedback({ type: 'error', message: `Submission error: ${(err as Error).message}` });
    } finally {
      setSubmitting(false);
    }
  };

  const handleAttachManifest = async (profileId: string) => {
    if (!manifestJson.trim() && !manifestUrl.trim()) {
      setFeedback({ type: 'error', message: 'Please provide manifest JSON or a manifest URL.' });
      return;
    }

    try {
      setAttachingManifest(true);
      setFeedback({ type: 'info', message: 'Attaching creator-authorized manifest to profile...' });

      const res = await fetchJsonWithTimeout<{
        success: boolean;
        profile?: BackfillProfile;
        inventoryCount?: number;
        error?: string;
      }>(`/api/backfill/profiles/${profileId}/manifest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          manifestJson: manifestJson.trim() || undefined,
          manifestUrl: manifestUrl.trim() || undefined,
        }),
      });

      if (res.ok && res.data?.success) {
        setFeedback({
          type: 'success',
          message: `Manifest attached successfully! ${res.data.inventoryCount || 0} Reels indexed into historical queue.`,
        });
        setManifestJson('');
        setManifestUrl('');
        loadSummary();
      } else {
        setFeedback({
          type: 'error',
          message: res.data?.error || 'Failed to attach manifest to profile.',
        });
      }
    } catch (err) {
      setFeedback({ type: 'error', message: `Manifest attachment error: ${(err as Error).message}` });
    } finally {
      setAttachingManifest(false);
    }
  };

  const handleRetryReel = async (reelId: string) => {
    try {
      setRetryingReelId(reelId);
      const res = await fetchJsonWithTimeout<{ success: boolean; reel?: BackfillReel; error?: string }>(
        `/api/backfill/reels/${reelId}/retry`,
        { method: 'POST' }
      );
      if (res.ok && res.data?.success) {
        setFeedback({ type: 'success', message: `Reel #${res.data.reel?.shortcode} reset to PENDING for retry.` });
        loadSummary();
      } else {
        setFeedback({ type: 'error', message: res.data?.error || 'Failed to reset reel for retry.' });
      }
    } catch (err) {
      setFeedback({ type: 'error', message: `Retry error: ${(err as Error).message}` });
    } finally {
      setRetryingReelId(null);
    }
  };

  const handleProcessNext = async () => {
    if (!summary?.profile) return;
    try {
      setProcessingBatch(true);
      setFeedback({ type: 'info', message: 'Processing next eligible Reels in daily batch...' });

      const res = await fetchJsonWithTimeout<{
        success: boolean;
        processedCount: number;
        failedCount: number;
        pausedQuota: boolean;
        reason?: string;
      }>('/api/backfill/process-next', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileId: summary.profile.id,
          maxItems: 5,
        }),
      });

      if (res.ok && res.data?.success) {
        setFeedback({
          type: 'success',
          message: `Daily batch complete: ${res.data.processedCount} uploaded, ${res.data.failedCount} failed. ${res.data.reason || ''}`,
        });
        loadSummary();
      } else {
        setFeedback({
          type: 'error',
          message: res.data?.reason || 'Batch processing encountered an issue.',
        });
      }
    } catch (err) {
      setFeedback({ type: 'error', message: `Batch execution error: ${(err as Error).message}` });
    } finally {
      setProcessingBatch(false);
    }
  };

  const handlePauseToggle = async () => {
    if (!summary?.profile) return;
    const isPaused = summary.profile.is_paused;
    const endpoint = isPaused ? '/api/backfill/resume' : '/api/backfill/pause';

    try {
      const res = await fetchJsonWithTimeout<{ success: boolean }>(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId: summary.profile.id }),
      });

      if (res.ok && res.data?.success) {
        loadSummary();
      }
    } catch (err) {
      console.error('Failed to toggle pause:', err);
    }
  };

  const handleCheckNewArrivals = async () => {
    if (!summary?.profile) return;
    try {
      setCheckingNew(true);
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        newArrivalsCount: number;
        duplicatesSkipped: number;
      }>('/api/backfill/check-new', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ profileId: summary.profile.id }),
      });

      if (res.ok && res.data?.success) {
        setFeedback({
          type: 'success',
          message: `Checked profile: ${res.data.newArrivalsCount} new arrivals queued, ${res.data.duplicatesSkipped} duplicates skipped.`,
        });
        loadSummary();
      }
    } catch (err) {
      setFeedback({ type: 'error', message: `Check failed: ${(err as Error).message}` });
    } finally {
      setCheckingNew(false);
    }
  };

  const p = summary?.profile;
  const cp = summary?.checkpoint;
  const usage = summary?.todayUsage;

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-8">
      {/* Top Header */}
      <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-4 border-b border-gray-800 pb-6">
        <div>
          <div className="flex items-center gap-3">
            <div className="p-2 bg-gradient-to-tr from-pink-500 to-amber-500 rounded-lg text-white">
              <Compass className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-2xl font-bold text-white tracking-tight">
                Instagram Profile Backfill Engine
              </h1>
              <p className="text-sm text-gray-400">
                Persistent Profile-to-YouTube Shorts Migration with Zero Meta API Dependencies
              </p>
            </div>
          </div>
        </div>

        <div className="flex items-center gap-3">
          <button
            onClick={loadSummary}
            disabled={loadingSummary}
            className="flex items-center gap-2 px-3 py-1.5 text-xs font-medium text-gray-300 bg-gray-900 border border-gray-700 rounded hover:bg-gray-800 transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loadingSummary ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <Link
            href="/"
            className="text-xs text-gray-400 hover:text-gray-200 transition underline underline-offset-4"
          >
            Back to Dashboard
          </Link>
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`p-4 rounded-lg flex items-start gap-3 border ${
            feedback.type === 'success'
              ? 'bg-emerald-950/40 border-emerald-800/60 text-emerald-300'
              : feedback.type === 'error'
              ? 'bg-red-950/40 border-red-800/60 text-red-300'
              : 'bg-blue-950/40 border-blue-800/60 text-blue-300'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-5 h-5 shrink-0 mt-0.5" />
          ) : feedback.type === 'error' ? (
            <AlertCircle className="w-5 h-5 shrink-0 mt-0.5" />
          ) : (
            <RefreshCw className="w-5 h-5 shrink-0 mt-0.5 animate-spin" />
          )}
          <span className="text-sm whitespace-pre-line">{feedback.message}</span>
        </div>
      )}

      {/* Profile Submission Form */}
      <div className="bg-gray-900/60 border border-gray-800 rounded-xl p-6 shadow-sm">
        <h2 className="text-lg font-semibold text-white mb-2 flex items-center gap-2">
          <Film className="w-5 h-5 text-pink-400" />
          Submit Instagram Profile for Backfill
        </h2>
        <p className="text-sm text-gray-400 mb-6">
          Enter an Instagram profile URL. AutoShorts will discover available public Reels, construct a historical inventory sorted newest to oldest, and publish Reels within your configured daily quota (currently {summary?.todayUsage?.max_daily_limit ?? 2} Shorts/day).
        </p>

        <form onSubmit={handleSubmitProfile} className="space-y-4">
          <div>
            <label className="block text-xs font-semibold text-gray-300 uppercase tracking-wider mb-1">
              Profile URL
            </label>
            <div className="flex flex-col sm:flex-row gap-3">
              <input
                type="text"
                placeholder="https://www.instagram.com/zackdfilms/"
                value={profileUrl}
                onChange={(e) => setProfileUrl(e.target.value)}
                className="flex-1 bg-black/50 border border-gray-700 rounded-lg px-4 py-2.5 text-sm text-white placeholder-gray-500 focus:outline-none focus:ring-2 focus:ring-pink-500/50"
              />
              <button
                type="submit"
                disabled={submitting || !validatedUsername || !confirmedRights}
                className="px-6 py-2.5 bg-gradient-to-r from-pink-600 to-amber-600 hover:from-pink-500 hover:to-amber-500 disabled:opacity-50 text-white font-medium text-sm rounded-lg transition shadow flex items-center justify-center gap-2"
              >
                {submitting ? (
                  <>
                    <RefreshCw className="w-4 h-4 animate-spin" />
                    Discovering...
                  </>
                ) : (
                  <>
                    <Radio className="w-4 h-4" />
                    Ingest & Backfill
                  </>
                )}
              </button>
            </div>
            {validatedUsername && (
              <p className="text-xs text-emerald-400 mt-1.5 flex items-center gap-1">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Valid Instagram handle: <strong>@{validatedUsername}</strong>
              </p>
            )}
          </div>

          <div className="p-3.5 bg-black/40 border border-gray-800 rounded-lg flex items-start gap-3">
            <input
              type="checkbox"
              id="confirmRights"
              checked={confirmedRights}
              onChange={(e) => setConfirmedRights(e.target.checked)}
              className="mt-1 h-4 w-4 rounded border-gray-700 text-pink-600 focus:ring-pink-500"
            />
            <label htmlFor="confirmRights" className="text-xs text-gray-300 leading-relaxed cursor-pointer">
              <strong className="text-white">Content Rights Confirmation:</strong> I hereby certify that I own, or hold express written licensing/reuse authorization for, all Reels published on this profile. I understand that AutoShorts operates strictly with authorized content and enforces zero-evasion compliance.
            </label>
          </div>

          {/* Flexible Multi-Source Ingestion Tabs */}
          <div className="border border-gray-800 rounded-xl overflow-hidden bg-black/30">
            <div className="p-3 bg-gray-950 border-b border-gray-800 flex flex-wrap gap-2 text-xs">
              <button
                type="button"
                onClick={() => setActiveSourceTab('auto')}
                className={`px-3 py-1.5 rounded-lg font-medium transition ${
                  activeSourceTab === 'auto'
                    ? 'bg-pink-600 text-white shadow'
                    : 'text-gray-400 hover:text-gray-200 bg-gray-900'
                }`}
              >
                Auto (Priority Fallback)
              </button>
              <button
                type="button"
                onClick={() => setActiveSourceTab('media')}
                className={`px-3 py-1.5 rounded-lg font-medium transition ${
                  activeSourceTab === 'media'
                    ? 'bg-emerald-600 text-white shadow'
                    : 'text-gray-400 hover:text-gray-200 bg-gray-900'
                }`}
              >
                Source A: Direct Video URL
              </button>
              <button
                type="button"
                onClick={() => setActiveSourceTab('drive')}
                className={`px-3 py-1.5 rounded-lg font-medium transition ${
                  activeSourceTab === 'drive'
                    ? 'bg-blue-600 text-white shadow'
                    : 'text-gray-400 hover:text-gray-200 bg-gray-900'
                }`}
              >
                Source B: Google Drive Folder
              </button>
              <button
                type="button"
                onClick={() => setActiveSourceTab('export')}
                className={`px-3 py-1.5 rounded-lg font-medium transition ${
                  activeSourceTab === 'export'
                    ? 'bg-purple-600 text-white shadow'
                    : 'text-gray-400 hover:text-gray-200 bg-gray-900'
                }`}
              >
                Source C: Instagram Export
              </button>
              <button
                type="button"
                onClick={() => setActiveSourceTab('manifest')}
                className={`px-3 py-1.5 rounded-lg font-medium transition ${
                  activeSourceTab === 'manifest'
                    ? 'bg-indigo-600 text-white shadow'
                    : 'text-gray-400 hover:text-gray-200 bg-gray-900'
                }`}
              >
                Source D: Creator Manifest
              </button>
              <button
                type="button"
                onClick={() => setActiveSourceTab('web')}
                className={`px-3 py-1.5 rounded-lg font-medium transition ${
                  activeSourceTab === 'web'
                    ? 'bg-amber-600 text-white shadow'
                    : 'text-gray-400 hover:text-gray-200 bg-gray-900'
                }`}
              >
                Source E: Public Web
              </button>
            </div>

            <div className="p-4 space-y-4">
              {activeSourceTab === 'auto' && (
                <p className="text-xs text-gray-400 leading-relaxed">
                  <strong>Automatic Selection with Priority Fallback:</strong> AutoShorts automatically tries Source A (Direct Media) &rarr; Source B (Google Drive) &rarr; Source C (Instagram Export) &rarr; Source D (Manifest) &rarr; Source E (Public Web). You can populate any of the fields below or leave blank for public discovery.
                </p>
              )}

              {(activeSourceTab === 'auto' || activeSourceTab === 'media') && (
                <div>
                  <label className="block text-[11px] font-semibold text-emerald-400 uppercase tracking-wider mb-1">
                    Source A: Direct MP4 Video URL (Optional)
                  </label>
                  <input
                    type="url"
                    placeholder="https://storage.googleapis.com/my-bucket/sample-reel.mp4"
                    value={directVideoUrl}
                    onChange={(e) => setDirectVideoUrl(e.target.value)}
                    className="w-full bg-black/60 border border-gray-700 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-emerald-500"
                  />
                </div>
              )}

              {(activeSourceTab === 'auto' || activeSourceTab === 'drive') && (
                <div>
                  <label className="block text-[11px] font-semibold text-blue-400 uppercase tracking-wider mb-1">
                    Source B: Google Drive Folder ID (Optional — uses drive.file authorization)
                  </label>
                  <input
                    type="text"
                    placeholder="1aBcDeFgHiJkLmNoPqRsTuVwXyZ"
                    value={driveFolderId}
                    onChange={(e) => setDriveFolderId(e.target.value)}
                    className="w-full bg-black/60 border border-gray-700 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-blue-500"
                  />
                </div>
              )}

              {(activeSourceTab === 'auto' || activeSourceTab === 'export') && (
                <div className="space-y-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-purple-400 uppercase tracking-wider mb-1">
                      Source C: Instagram &quot;Download Your Information&quot; Export URL (Optional)
                    </label>
                    <input
                      type="url"
                      placeholder="https://example.com/reels.json"
                      value={exportUrl}
                      onChange={(e) => setExportUrl(e.target.value)}
                      className="w-full bg-black/60 border border-gray-700 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-purple-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-purple-400 uppercase tracking-wider mb-1">
                      Source C: Instagram Export JSON (Optional — paste reels.json or posts_1.json)
                    </label>
                    <textarea
                      rows={3}
                      placeholder='{"ig_reels_media": [{"media": [{"uri": "media/reels/video.mp4", "creation_timestamp": 1705000000}]}]}'
                      value={exportJson}
                      onChange={(e) => setExportJson(e.target.value)}
                      className="w-full bg-black/60 border border-gray-700 rounded-lg p-3 font-mono text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-purple-500"
                    />
                  </div>
                </div>
              )}

              {(activeSourceTab === 'auto' || activeSourceTab === 'manifest') && (
                <div className="space-y-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-indigo-400 uppercase tracking-wider mb-1">
                      Source D: Creator Manifest URL (Optional)
                    </label>
                    <input
                      type="url"
                      placeholder="https://example.com/authorized-manifest.json"
                      value={manifestUrl}
                      onChange={(e) => setManifestUrl(e.target.value)}
                      className="w-full bg-black/60 border border-gray-700 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-indigo-400 uppercase tracking-wider mb-1">
                      Source D: Creator Manifest JSON (Optional)
                    </label>
                    <textarea
                      rows={3}
                      placeholder='[{"shortcode":"C3b4XyzABC1","caption":"My Video Title","mediaUrl":"https://..."}]'
                      value={manifestJson}
                      onChange={(e) => setManifestJson(e.target.value)}
                      className="w-full bg-black/60 border border-gray-700 rounded-lg p-3 font-mono text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                    />
                  </div>
                </div>
              )}

              {activeSourceTab === 'web' && (
                <p className="text-xs text-amber-300/80 leading-relaxed">
                  <strong>Source E: Public Web Discovery:</strong> Standard public web scraping without credentials. If Instagram requires login (LOGIN_GATED), AutoShorts honestly reports gating without bypassing access controls.
                </p>
              )}
            </div>
          </div>
        </form>
      </div>

      {/* Login Gated Alert Banner with Action */}
      {p && p.discovery_status === 'LOGIN_GATED' && (
        <div className="bg-amber-950/40 border border-amber-800/80 rounded-xl p-5 space-y-4">
          <div className="flex items-start gap-3">
            <AlertTriangle className="w-5 h-5 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <h3 className="text-sm font-semibold text-amber-200">
                Instagram Discovery Login-Gated: Anonymous Web Access Blocked
              </h3>
              <p className="text-xs text-amber-300/90 mt-1 leading-relaxed">
                Instagram served an unauthenticated React shell without server-rendered clip data for <strong>@{p.username}</strong>. AutoShorts complies strictly with platform access controls and does not use CAPTCHA solvers, session hijacking, or scraping proxies.
              </p>
              <p className="text-xs text-amber-200 font-medium mt-2">
                As the owner of @{p.username}, you can attach an authorized Reel manifest or direct media URLs to establish the backfill queue:
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-2">
            <input
              type="text"
              placeholder="Manifest URL (https://...)"
              value={manifestUrl}
              onChange={(e) => setManifestUrl(e.target.value)}
              className="bg-black/60 border border-amber-800/60 rounded-lg px-3 py-2 text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
            />
            <button
              type="button"
              onClick={() => handleAttachManifest(p.id)}
              disabled={attachingManifest || (!manifestJson.trim() && !manifestUrl.trim())}
              className="px-4 py-2 bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-xs font-semibold rounded-lg transition flex items-center justify-center gap-2 shadow"
            >
              {attachingManifest ? (
                <>
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                  Attaching Manifest...
                </>
              ) : (
                <>
                  <FileCode className="w-3.5 h-3.5" />
                  Attach Authorized Manifest
                </>
              )}
            </button>
          </div>
          <textarea
            rows={2}
            placeholder='Or paste raw JSON manifest: [{"shortcode":"C3b4XyzABC1", "caption":"Title", "mediaUrl":"https://..."}]'
            value={manifestJson}
            onChange={(e) => setManifestJson(e.target.value)}
            className="w-full bg-black/60 border border-amber-800/60 rounded-lg p-2.5 font-mono text-xs text-white placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-amber-500"
          />
        </div>
      )}

      {/* Progress & Metrics Dashboard */}
      {p && (
        <div className="space-y-6">
          {/* Status Metrics Grid Row 1 */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            {/* 1. Historical Backfill Snapshot */}
            <div className="bg-gray-900/60 border border-gray-800 rounded-xl p-5">
              <div className="flex items-center justify-between text-gray-400 text-xs mb-2">
                <span>HISTORICAL BACKFILL</span>
                <Film className="w-4 h-4 text-pink-400" />
              </div>
              <div className="text-2xl font-bold text-white">
                {cp?.last_completed_position || 0} / {summary.historicalInventoryCount || 0}
              </div>
              <div className="w-full bg-gray-800 h-2 rounded-full mt-3 overflow-hidden">
                <div
                  className="bg-gradient-to-r from-pink-500 to-amber-500 h-full rounded-full transition-all duration-500"
                  style={{
                    width: `${
                      summary.historicalInventoryCount > 0
                        ? Math.min(
                            100,
                            Math.round(
                              ((cp?.last_completed_position || 0) / summary.historicalInventoryCount) *
                                100
                            )
                          )
                        : 0
                    }%`,
                  }}
                />
              </div>
              <p className="text-xs text-gray-400 mt-2">
                Order: Newest to oldest historical snapshot
              </p>
            </div>

            {/* 2. Today's Uploads */}
            <div className="bg-gray-900/60 border border-gray-800 rounded-xl p-5">
              <div className="flex items-center justify-between text-gray-400 text-xs mb-2">
                <span>TODAY&apos;S UPLOADS</span>
                <Calendar className="w-4 h-4 text-emerald-400" />
              </div>
              <div className="text-2xl font-bold text-white">
                {usage?.upload_count || 0} / {usage?.max_daily_limit || 2}
              </div>
              <div className="text-xs text-gray-400 mt-3 flex items-center justify-between">
                <span>Daily Limit: {usage?.max_daily_limit || 2}/day</span>
                <span
                  className={
                    (usage?.upload_count || 0) >= (usage?.max_daily_limit || 2)
                      ? 'text-amber-400 font-semibold'
                      : 'text-emerald-400 font-semibold'
                  }
                >
                  {(usage?.upload_count || 0) >= (usage?.max_daily_limit || 2)
                    ? 'Limit Reached'
                    : 'Slots Open'}
                </span>
              </div>
              <p className="text-xs text-gray-500 mt-1">Quota resets daily at 00:00 IST (Asia/Kolkata)</p>
            </div>

            {/* 3. Next Reel in Queue */}
            <div className="bg-gray-900/60 border border-gray-800 rounded-xl p-5">
              <div className="flex items-center justify-between text-gray-400 text-xs mb-2">
                <span>NEXT QUEUE POSITION</span>
                <ArrowRight className="w-4 h-4 text-blue-400" />
              </div>
              <div className="text-lg font-bold text-white truncate">
                {summary.nextReel ? (
                  `Pos ${summary.nextReel.historical_position}: #${summary.nextReel.shortcode}`
                ) : (
                  <span className="text-gray-500">None Pending</span>
                )}
              </div>
              <p className="text-xs text-gray-400 mt-3">
                {summary.currentReel ? (
                  <span className="text-amber-400 font-medium">Currently in-flight...</span>
                ) : (
                  'Ready for scheduled run'
                )}
              </p>
            </div>

            {/* 4. Failure & Checkpoint Health */}
            <div className="bg-gray-900/60 border border-gray-800 rounded-xl p-5">
              <div className="flex items-center justify-between text-gray-400 text-xs mb-2">
                <span>FAILED REELS</span>
                <AlertTriangle className="w-4 h-4 text-amber-400" />
              </div>
              <div className="text-2xl font-bold text-white">{summary.failedCount}</div>
              <p className="text-xs text-gray-400 mt-3">
                {summary.failedCount === 0
                  ? 'Zero failed items'
                  : 'Preserved at position; never skipped'}
              </p>
            </div>
          </div>

          {/* Diagnostic Counts Grid Row 2 */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            <div className="bg-black/40 border border-gray-800 rounded-lg p-3 text-center">
              <div className="text-[11px] text-gray-400 uppercase tracking-wider">Profiles</div>
              <div className="text-lg font-bold text-white mt-1">
                {summary.profilesSubmittedCount ?? (p ? 1 : 0)}
              </div>
            </div>
            <div className="bg-black/40 border border-gray-800 rounded-lg p-3 text-center">
              <div className="text-[11px] text-gray-400 uppercase tracking-wider">Discovered</div>
              <div className="text-lg font-bold text-purple-400 mt-1">
                {summary.reelsDiscoveredCount ?? summary.totalDiscovered}
              </div>
            </div>
            <div className="bg-black/40 border border-gray-800 rounded-lg p-3 text-center">
              <div className="text-[11px] text-gray-400 uppercase tracking-wider">With Metadata</div>
              <div className="text-lg font-bold text-blue-400 mt-1">
                {summary.reelsWithMetadataCount ?? 0}
              </div>
            </div>
            <div className="bg-black/40 border border-gray-800 rounded-lg p-3 text-center">
              <div className="text-[11px] text-gray-400 uppercase tracking-wider">Auth Media</div>
              <div className="text-lg font-bold text-emerald-400 mt-1">
                {summary.authorizedMediaCount ?? 0}
              </div>
            </div>
            <div className="bg-black/40 border border-gray-800 rounded-lg p-3 text-center">
              <div className="text-[11px] text-gray-400 uppercase tracking-wider">Drive Archived</div>
              <div className="text-lg font-bold text-amber-400 mt-1">
                {summary.mediaArchivedCount ?? 0}
              </div>
            </div>
            <div className="bg-black/40 border border-gray-800 rounded-lg p-3 text-center">
              <div className="text-[11px] text-gray-400 uppercase tracking-wider">New Arrivals</div>
              <div className="text-lg font-bold text-cyan-400 mt-1">
                {summary.newArrivalsCount ?? 0}
              </div>
            </div>
          </div>

          {/* Action Bar */}
          <div className="bg-gray-900/40 border border-gray-800 rounded-xl p-4 flex flex-wrap items-center justify-between gap-4">
            <div className="flex items-center gap-3">
              <div className="text-sm text-gray-300">
                Active Profile: <strong className="text-white">@{p.username}</strong>
                {p.display_name && ` (${p.display_name})`}
              </div>
              <span
                className={`text-xs px-2 py-0.5 rounded-full font-medium ${
                  p.is_paused
                    ? 'bg-amber-950 text-amber-300 border border-amber-800'
                    : 'bg-emerald-950 text-emerald-300 border border-emerald-800'
                }`}
              >
                {p.is_paused ? 'PAUSED' : 'ACTIVE'}
              </span>
              <span
                className={`text-xs px-2 py-0.5 rounded-full font-mono ${
                  p.discovery_status === 'DISCOVERED'
                    ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                    : p.discovery_status === 'LOGIN_GATED'
                    ? 'bg-amber-950 text-amber-400 border border-amber-800'
                    : 'bg-gray-800 text-gray-400 border border-gray-700'
                }`}
              >
                {p.discovery_status}
              </span>
            </div>

            <div className="flex items-center gap-2">
              <button
                onClick={handlePauseToggle}
                className="px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-gray-200 text-xs font-medium rounded-lg transition flex items-center gap-1.5"
              >
                {p.is_paused ? <Play className="w-3.5 h-3.5 text-emerald-400" /> : <Pause className="w-3.5 h-3.5 text-amber-400" />}
                {p.is_paused ? 'Resume' : 'Pause'}
              </button>

              <button
                onClick={handleCheckNewArrivals}
                disabled={checkingNew}
                className="px-3 py-1.5 bg-gray-800 hover:bg-gray-700 text-gray-200 text-xs font-medium rounded-lg transition flex items-center gap-1.5"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${checkingNew ? 'animate-spin' : ''}`} />
                Check New Reels
              </button>

              <button
                onClick={handleProcessNext}
                disabled={
                  processingBatch ||
                  p.is_paused ||
                  (usage?.upload_count || 0) >= (usage?.max_daily_limit || 2)
                }
                className="px-4 py-1.5 bg-gradient-to-r from-pink-600 to-amber-600 hover:from-pink-500 hover:to-amber-500 disabled:opacity-50 text-white text-xs font-medium rounded-lg transition flex items-center gap-1.5 shadow"
              >
                {processingBatch ? (
                  <>
                    <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                    Uploading...
                  </>
                ) : (
                  <>
                    <Play className="w-3.5 h-3.5" />
                    Process Daily Batch (Max {usage?.max_daily_limit || 2})
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Provider Health Cards */}
          <div className="bg-gray-900/60 border border-gray-800 rounded-xl p-5">
            <h3 className="text-sm font-semibold text-white mb-3 flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-400" />
              Non-Meta Discovery Provider Health Status
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {summary.providerHealth.map((prov) => (
                <div
                  key={prov.provider_name}
                  className="bg-black/40 border border-gray-800 rounded-lg p-3.5 space-y-2"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-gray-200">{prov.provider_name}</span>
                    <span
                      className={`text-[10px] px-2 py-0.5 rounded font-medium ${
                        prov.status === 'HEALTHY'
                          ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                          : prov.status === 'DEGRADED'
                          ? 'bg-amber-950 text-amber-400 border border-amber-800'
                          : 'bg-gray-800 text-gray-400 border border-gray-700'
                      }`}
                    >
                      {prov.status}
                    </span>
                  </div>
                  <div className="text-xs text-gray-400 flex items-center justify-between">
                    <span>Success Rate:</span>
                    <span className="text-gray-200 font-medium">{prov.success_rate_percent}%</span>
                  </div>
                  <div className="text-[11px] text-gray-500 truncate">
                    Calls: {prov.total_calls} | Failed: {prov.failed_calls}
                  </div>
                  {prov.last_error && (
                    <div className="text-[10px] text-red-400/90 truncate" title={prov.last_error}>
                      Error: {prov.last_error}
                    </div>
                  )}
                </div>
              ))}
            </div>
          </div>

          {/* Provenance & Multi-Source Ingestion Breakdown */}
          {summary.provenanceBreakdown && (
            <div className="bg-gray-900/60 border border-gray-800 rounded-xl p-5 shadow-sm space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-sm font-semibold text-white flex items-center gap-2">
                  <ShieldCheck className="w-4 h-4 text-emerald-400" />
                  Content Provenance & Source Transparency Breakdown
                </h3>
                {p.selected_source && (
                  <span className="text-xs px-2.5 py-1 rounded-full font-medium bg-gradient-to-r from-pink-500/20 to-amber-500/20 text-pink-300 border border-pink-700/40">
                    Selected Source: <strong>{p.selected_source}</strong>
                  </span>
                )}
              </div>

              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
                <div className="bg-black/40 border border-gray-800 rounded-lg p-3">
                  <div className="text-[11px] text-gray-400 uppercase tracking-wider">Genuine IG</div>
                  <div className="text-lg font-bold text-emerald-400 mt-1">
                    {summary.provenanceBreakdown.genuineInstagramCount}
                  </div>
                  <div className="text-[10px] text-gray-500 mt-1">Public Discovery</div>
                </div>

                <div className="bg-black/40 border border-gray-800 rounded-lg p-3">
                  <div className="text-[11px] text-gray-400 uppercase tracking-wider">Owner Media</div>
                  <div className="text-lg font-bold text-blue-400 mt-1">
                    {summary.provenanceBreakdown.ownerMediaFilesCount}
                  </div>
                  <div className="text-[10px] text-gray-500 mt-1">Direct / Drive Files</div>
                </div>

                <div className="bg-black/40 border border-gray-800 rounded-lg p-3">
                  <div className="text-[11px] text-gray-400 uppercase tracking-wider">Owner Manifest</div>
                  <div className="text-lg font-bold text-indigo-400 mt-1">
                    {summary.provenanceBreakdown.ownerManifestCount}
                  </div>
                  <div className="text-[10px] text-gray-500 mt-1">Structured Entries</div>
                </div>

                <div className="bg-black/40 border border-gray-800 rounded-lg p-3">
                  <div className="text-[11px] text-gray-400 uppercase tracking-wider">Export Entries</div>
                  <div className="text-lg font-bold text-purple-400 mt-1">
                    {summary.provenanceBreakdown.importedExportCount}
                  </div>
                  <div className="text-[10px] text-gray-500 mt-1">Data Download Import</div>
                </div>

                <div className="bg-black/40 border border-gray-800 rounded-lg p-3">
                  <div className="text-[11px] text-gray-400 uppercase tracking-wider">Synthetic Fixtures</div>
                  <div className="text-lg font-bold text-gray-400 mt-1">
                    {summary.provenanceBreakdown.syntheticFixtureCount}
                  </div>
                  <div className="text-[10px] text-gray-500 mt-1">Segregated Tests</div>
                </div>
              </div>
            </div>
          )}

          {/* Reel Inventory Snapshot Table */}
          <div className="bg-gray-900/60 border border-gray-800 rounded-xl overflow-hidden shadow-sm">
            <div className="p-4 border-b border-gray-800 flex items-center justify-between">
              <h3 className="text-sm font-semibold text-white">
                Historical Reel Inventory (Newest to Oldest)
              </h3>
              <span className="text-xs text-gray-400">
                Showing {summary.recentReels.length} / {summary.historicalInventoryCount} Reels
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-gray-800 bg-black/40 text-gray-400">
                    <th className="py-2.5 px-4 font-medium">Position</th>
                    <th className="py-2.5 px-4 font-medium">Queue</th>
                    <th className="py-2.5 px-4 font-medium">Shortcode</th>
                    <th className="py-2.5 px-4 font-medium">Published</th>
                    <th className="py-2.5 px-4 font-medium">Status</th>
                    <th className="py-2.5 px-4 font-medium">YouTube Shorts</th>
                    <th className="py-2.5 px-4 font-medium">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-800/60 text-gray-300">
                  {summary.recentReels.map((reel) => (
                    <tr key={reel.id} className="hover:bg-gray-800/30 transition">
                      <td className="py-3 px-4 font-medium text-white">
                        {reel.historical_position !== null ? `#${reel.historical_position}` : '—'}
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`text-[10px] px-1.5 py-0.5 rounded font-mono ${
                            reel.queue_type === 'HISTORICAL'
                              ? 'bg-purple-950 text-purple-300 border border-purple-800'
                              : 'bg-blue-950 text-blue-300 border border-blue-800'
                          }`}
                        >
                          {reel.queue_type}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        <a
                          href={reel.canonical_url}
                          target="_blank"
                          rel="noreferrer"
                          className="text-pink-400 hover:text-pink-300 underline underline-offset-2 flex items-center gap-1 font-mono"
                        >
                          {reel.shortcode}
                          <ExternalLink className="w-3 h-3" />
                        </a>
                      </td>
                      <td className="py-3 px-4 text-gray-400">
                        {new Date(reel.published_at).toLocaleDateString()}
                      </td>
                      <td className="py-3 px-4">
                        <span
                          className={`text-[10px] px-2 py-0.5 rounded font-medium ${
                            reel.processing_status === 'COMPLETED'
                              ? 'bg-emerald-950 text-emerald-400 border border-emerald-800'
                              : reel.processing_status === 'PROCESSING'
                              ? 'bg-amber-950 text-amber-400 border border-amber-800 animate-pulse'
                              : reel.processing_status === 'FAILED'
                              ? 'bg-red-950 text-red-400 border border-red-800'
                              : 'bg-gray-800 text-gray-300 border border-gray-700'
                          }`}
                        >
                          {reel.processing_status}
                        </span>
                      </td>
                      <td className="py-3 px-4">
                        {reel.youtube_video_id ? (
                          <a
                            href={reel.youtube_video_url || `https://youtube.com/shorts/${reel.youtube_video_id}`}
                            target="_blank"
                            rel="noreferrer"
                            className="text-emerald-400 hover:text-emerald-300 underline underline-offset-2 flex items-center gap-1"
                          >
                            Watch Short ({reel.youtube_video_id})
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        ) : (
                          <span className="text-gray-500">—</span>
                        )}
                      </td>
                      <td className="py-3 px-4">
                        {reel.processing_status === 'FAILED' ? (
                          <button
                            type="button"
                            onClick={() => handleRetryReel(reel.id)}
                            disabled={retryingReelId === reel.id}
                            className="px-2.5 py-1 bg-red-950 hover:bg-red-900 border border-red-800 text-red-200 text-[10px] rounded font-medium transition flex items-center gap-1"
                          >
                            <RotateCcw className={`w-3 h-3 ${retryingReelId === reel.id ? 'animate-spin' : ''}`} />
                            Retry
                          </button>
                        ) : (
                          <span className="text-gray-600">—</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
