'use client';

import React from 'react';
import Link from 'next/link';
import {
  Film,
  UploadCloud,
  AlertTriangle,
  HardDrive,
  ArrowUpRight,
} from 'lucide-react';
import { Instagram } from '@/components/ui/Icons';
import { DashboardMetrics } from '@/types';

interface MetricsGridProps {
  metrics: DashboardMetrics;
}

export function MetricsGrid({ metrics }: MetricsGridProps) {
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
      {/* 1. Monitored Profiles */}
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 hover:border-zinc-700 transition-all flex flex-col justify-between">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Monitored Profiles
          </span>
          <div className="w-8 h-8 rounded-lg bg-pink-500/10 text-pink-400 flex items-center justify-center">
            <Instagram className="w-4 h-4" />
          </div>
        </div>
        <div className="mt-4 flex items-baseline justify-between">
          <div>
            <span className="text-3xl font-bold tracking-tight text-white">
              {metrics.total_accounts}
            </span>
            <span className="text-xs text-zinc-400 ml-2">
              ({metrics.active_accounts_count} active)
            </span>
          </div>
          <Link
            href="/accounts"
            className="text-xs text-rose-400 hover:text-rose-300 font-medium flex items-center gap-0.5"
          >
            Manage <ArrowUpRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </div>

      {/* 2. Active Monitored Source */}
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 hover:border-zinc-700 transition-all flex flex-col justify-between">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Active Monitored Source
          </span>
          <div className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
        </div>
        <div className="mt-4 flex items-center justify-between">
          {metrics.active_account ? (
            <div className="flex items-center gap-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={metrics.active_account.profile_picture_url}
                alt={metrics.active_account.username}
                className="w-10 h-10 rounded-full object-cover ring-2 ring-rose-500/40"
              />
              <div>
                <span className="text-base font-bold text-white block">
                  @{metrics.active_account.username}
                </span>
                <span className="text-xs text-emerald-400 font-medium">Selected for pipeline</span>
              </div>
            </div>
          ) : (
            <div>
              <span className="text-sm font-semibold text-amber-400 block">No Active Profile</span>
              <span className="text-xs text-zinc-400">Select one in Profiles</span>
            </div>
          )}
          <Link
            href="/accounts"
            className="text-xs text-zinc-400 hover:text-white font-medium flex items-center gap-0.5"
          >
            Switch <ArrowUpRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </div>

      {/* 3. Total Reels Detected */}
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 hover:border-zinc-700 transition-all flex flex-col justify-between">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Reels Detected
          </span>
          <div className="w-8 h-8 rounded-lg bg-purple-500/10 text-purple-400 flex items-center justify-center">
            <Film className="w-4 h-4" />
          </div>
        </div>
        <div className="mt-4 flex items-baseline justify-between gap-2">
          <div>
            <span className="text-3xl font-bold tracking-tight text-white">
              {metrics.total_reels_detected}
            </span>
            <span
              className={`text-xs ml-2 font-medium ${
                metrics.reels_detected_today > 0 ? 'text-emerald-400' : 'text-zinc-400'
              }`}
            >
              {metrics.reels_detected_today > 0
                ? `+${metrics.reels_detected_today} today`
                : '0 today'}
            </span>
          </div>
          <Link
            href="/uploads"
            className="text-xs text-purple-400 hover:text-purple-300 font-medium flex items-center gap-0.5 shrink-0"
          >
            History <ArrowUpRight className="w-3.5 h-3.5" />
          </Link>
        </div>
      </div>

      {/* 4. Total Videos Uploaded */}
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 hover:border-zinc-700 transition-all flex flex-col justify-between">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            YouTube Shorts Uploaded
          </span>
          <div className="w-8 h-8 rounded-lg bg-red-500/10 text-red-400 flex items-center justify-center">
            <UploadCloud className="w-4 h-4" />
          </div>
        </div>
        <div className="mt-4 flex items-baseline justify-between gap-2">
          <div>
            <span className="text-3xl font-bold tracking-tight text-white">
              {metrics.total_videos_uploaded}
            </span>
            <span className="text-xs text-zinc-400 ml-2">
              {metrics.in_progress_uploads > 0 ? `${metrics.in_progress_uploads} active` : 'Published'}
            </span>
          </div>
          {metrics.success_rate === null ? (
            <span
              title="No completed or failed uploads recorded yet"
              className="text-xs px-2 py-0.5 rounded-full bg-zinc-800 text-zinc-400 font-semibold border border-zinc-700 shrink-0"
            >
              N/A
            </span>
          ) : (
            <span
              className={`text-xs px-2 py-0.5 rounded-full font-semibold border shrink-0 ${
                metrics.success_rate >= 80
                  ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                  : metrics.success_rate >= 50
                    ? 'bg-amber-500/10 text-amber-400 border-amber-500/20'
                    : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
              }`}
            >
              {metrics.success_rate}% Success
            </span>
          )}
        </div>
      </div>

      {/* 5. Failed Uploads */}
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 hover:border-zinc-700 transition-all flex flex-col justify-between">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Failed Uploads
          </span>
          <div className="w-8 h-8 rounded-lg bg-rose-500/10 text-rose-400 flex items-center justify-center">
            <AlertTriangle className="w-4 h-4" />
          </div>
        </div>
        <div className="mt-4 flex items-baseline justify-between gap-2">
          <div>
            <span
              className={`text-3xl font-bold tracking-tight ${
                metrics.failed_uploads > 0 ? 'text-rose-400' : 'text-white'
              }`}
            >
              {metrics.failed_uploads}
            </span>
            <span className="text-xs text-zinc-400 ml-2">
              {metrics.failed_uploads > 0 ? 'Needs attention' : 'Healthy queue'}
            </span>
          </div>
          {metrics.failed_uploads > 0 && (
            <Link
              href="/uploads?status=FAILED"
              className="text-xs text-rose-400 hover:underline font-medium flex items-center gap-0.5 shrink-0"
            >
              Retry <ArrowUpRight className="w-3.5 h-3.5" />
            </Link>
          )}
        </div>
      </div>

      {/* 6. Storage Usage */}
      <div className="bg-zinc-900/60 border border-zinc-800 rounded-2xl p-5 hover:border-zinc-700 transition-all flex flex-col justify-between">
        <div className="flex items-center justify-between">
          <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
            Google Drive Storage
          </span>
          <div className="w-8 h-8 rounded-lg bg-blue-500/10 text-blue-400 flex items-center justify-center">
            <HardDrive className="w-4 h-4" />
          </div>
        </div>
        <div className="mt-3">
          <div className="flex justify-between text-xs mb-1.5 gap-2">
            {!metrics.storage.connected ? (
              <>
                <span className="text-zinc-400 font-semibold">N/A</span>
                <span className="text-zinc-500">Disconnected</span>
              </>
            ) : metrics.storage.available && metrics.storage.percentage !== null ? (
              <>
                <span className="text-zinc-300 font-semibold">
                  {metrics.storage.used_formatted} of {metrics.storage.total_formatted}
                </span>
                <span className="text-zinc-400">{metrics.storage.percentage}% used</span>
              </>
            ) : (
              <>
                <span className="text-zinc-300 font-semibold">Quota N/A</span>
                <span className="text-emerald-400 font-medium">Connected</span>
              </>
            )}
          </div>
          {/* Progress Bar */}
          <div className="w-full h-2 rounded-full bg-zinc-800 overflow-hidden">
            <div
              className="h-full rounded-full bg-gradient-to-r from-blue-500 to-cyan-400 transition-all duration-500"
              style={{
                width: `${
                  metrics.storage.connected && metrics.storage.percentage !== null
                    ? Math.min(metrics.storage.percentage, 100)
                    : 0
                }%`,
              }}
            />
          </div>
          <span className="text-[11px] text-zinc-400 mt-2 block truncate">
            {!metrics.storage.connected
              ? `Target: "${metrics.storage.folder_name}" • Stored videos: N/A`
              : `Target: "${metrics.storage.folder_name}" (${metrics.storage.reels_stored ?? 0} videos stored)`}
          </span>
        </div>
      </div>

      {/* 7. End-to-End Automated Pipeline Breakdown (Phase 11I.2) */}
      {metrics.pipeline_metrics && (
        <div className="sm:col-span-2 lg:col-span-3 bg-zinc-900/60 border border-zinc-800 rounded-2xl p-4">
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
              End-to-End Pipeline Breakdown
            </span>
            <Link
              href="/uploads"
              className="text-xs text-cyan-400 hover:text-cyan-300 font-medium flex items-center gap-0.5"
            >
              Inspect All Jobs <ArrowUpRight className="w-3.5 h-3.5" />
            </Link>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-8 gap-2.5 text-xs">
            {[
              { label: 'Submitted', value: metrics.pipeline_metrics.reels_submitted, color: 'text-white' },
              { label: 'Drive Archived', value: metrics.pipeline_metrics.archived_in_drive, color: 'text-cyan-300' },
              { label: 'AI Metadata', value: metrics.pipeline_metrics.metadata_generated, color: 'text-purple-300' },
              { label: 'In Progress', value: metrics.pipeline_metrics.uploads_in_progress, color: 'text-blue-300' },
              { label: 'YT Processing', value: metrics.pipeline_metrics.youtube_processing, color: 'text-teal-300' },
              { label: 'Shorts Done', value: metrics.pipeline_metrics.shorts_completed, color: 'text-emerald-400' },
              { label: 'Auto-Recovered', value: metrics.pipeline_metrics.auto_recovered_failures, color: 'text-emerald-300' },
              { label: 'Needs Auth', value: metrics.pipeline_metrics.requiring_authorization, color: 'text-amber-300' },
            ].map((item) => (
              <div
                key={item.label}
                className="bg-zinc-950/60 border border-zinc-800/80 rounded-xl px-3 py-2 flex flex-col"
              >
                <span className="text-[10px] text-zinc-400 font-medium truncate">{item.label}</span>
                <span className={`text-lg font-bold mt-0.5 ${item.color}`}>{item.value}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
