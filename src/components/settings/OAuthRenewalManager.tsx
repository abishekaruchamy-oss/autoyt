'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  Clock,
  CheckCircle2,
  AlertTriangle,
  AlertCircle,
  ShieldCheck,
  RefreshCw,
  ArrowRight,
  Info,
  HardDrive,
  UploadCloud,
} from 'lucide-react';
import type {
  GoogleOAuthHealthSummary,
  GoogleOAuthServiceHealth,
  OAuthWarningStage,
} from '@/types';

interface OAuthRenewalManagerProps {
  oauthHealth?: GoogleOAuthHealthSummary | null;
  reauthBothStep?: string | null;
  checkingService: 'drive' | 'youtube' | 'all' | null;
  diagnosticResults?: Partial<Record<'drive' | 'youtube', GoogleOAuthServiceHealth>> | null;
  onRunDiagnostics: (service: 'drive' | 'youtube' | 'all') => Promise<boolean>;
  onDismissReauthFlow?: () => void;
}

function formatIsoReadable(iso?: string | null): string {
  if (!iso) return 'Unknown';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 'Unknown';
  return new Date(ts).toLocaleString();
}

function getStageBadgeConfig(stage: OAuthWarningStage): {
  label: string;
  classes: string;
} {
  switch (stage) {
    case 'EXPIRED':
      return {
        label: 'Expired — Reauth Required',
        classes: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      };
    case 'DISCONNECTED':
      return {
        label: 'Not Authorized',
        classes: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      };
    case '24H':
      return {
        label: 'Critical (<24h left)',
        classes: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      };
    case '48H':
      return {
        label: 'Urgent (<=48h left)',
        classes: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      };
    case '5D':
      return {
        label: 'Warning (<=5d left)',
        classes: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      };
    case '7D':
      return {
        label: 'Active (7-Day Testing Window)',
        classes: 'bg-cyan-500/10 text-cyan-300 border-cyan-500/20',
      };
    case 'NONE':
      return {
        label: 'Active (Production Consent)',
        classes: 'bg-emerald-500/10 text-emerald-300 border-emerald-500/20',
      };
    default:
      return {
        label: 'Grant Date Unknown',
        classes: 'bg-zinc-800 text-zinc-300 border-zinc-700',
      };
  }
}

export function OAuthRenewalManager({
  oauthHealth,
  reauthBothStep,
  checkingService,
  diagnosticResults,
  onRunDiagnostics,
  onDismissReauthFlow,
}: OAuthRenewalManagerProps) {
  const autoVerifyTriggeredRef = useRef<string | null>(null);
  const [dualVerifyOutcome, setDualVerifyOutcome] = useState<'pending' | 'verified' | 'partial_failure' | null>(null);

  useEffect(() => {
    if (reauthBothStep === 'verify_both' && autoVerifyTriggeredRef.current !== 'verify_both') {
      autoVerifyTriggeredRef.current = 'verify_both';
      setDualVerifyOutcome('pending');
      void onRunDiagnostics('all').then((ok) => {
        setDualVerifyOutcome(ok ? 'verified' : 'partial_failure');
      });
    } else if (reauthBothStep !== 'verify_both') {
      autoVerifyTriggeredRef.current = null;
      if (reauthBothStep === 'youtube_next' || reauthBothStep === 'drive_failed' || reauthBothStep === 'youtube_failed') {
        setDualVerifyOutcome(null);
      }
    }
  }, [reauthBothStep, onRunDiagnostics]);

  const drive = oauthHealth?.drive;
  const youtube = oauthHealth?.youtube;
  const monitorCheck = oauthHealth?.lastMonitorCheck;

  const urgency = oauthHealth?.overallUrgency || 'UNKNOWN';
  const borderAccent =
    monitorCheck?.ok === false || urgency === 'EXPIRED' || urgency === '24H' || urgency === 'DISCONNECTED'
      ? 'border-rose-500/40 bg-rose-950/10'
      : urgency === '48H' || urgency === '5D'
      ? 'border-amber-500/40 bg-amber-950/10'
      : 'border-zinc-800 bg-zinc-900/60';

  const renderServiceCard = (
    svc: GoogleOAuthServiceHealth | undefined,
    title: string,
    icon: React.ReactNode,
    reauthHref: string
  ) => {
    const diag = diagnosticResults?.[svc?.service || 'drive'];
    const current = diag || svc;
    const stage = current?.warningStage || 'UNKNOWN';
    const stageBadge = getStageBadgeConfig(stage);
    const liveOk =
      current?.diagnosticStatus === 'HEALTHY' || current?.diagnosticStatus === 'REFRESH_SUCCESS';

    return (
      <div className="bg-zinc-950/70 border border-zinc-800 rounded-2xl p-4 space-y-3 text-xs">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <div className="flex items-center gap-2">
            {icon}
            <div>
              <p className="font-bold text-white">{title}</p>
              <p className="text-[11px] text-zinc-400 font-mono">
                {current?.service === 'youtube' && current.channelTitle
                  ? `${current.channelTitle} (${current.email || 'Connected'})`
                  : current?.email || 'Not Connected'}
              </p>
            </div>
          </div>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${stageBadge.classes}`}>
            {stageBadge.label}
          </span>
        </div>

        <div className="space-y-1.5 text-[11px]">
          <div className="flex justify-between gap-2">
            <span className="text-zinc-400">Countdown:</span>
            <span className="font-semibold text-zinc-200">{current?.countdownText || 'Unknown'}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-zinc-400">Consent Granted:</span>
            <span className="font-mono text-zinc-300">{formatIsoReadable(current?.lastAuthorizedAt)}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-zinc-400">Next Expiry (7d Testing):</span>
            <span className="font-mono text-zinc-200">
              {oauthHealth?.consentScreenMode === 'production'
                ? 'No 7d Testing Cap'
                : formatIsoReadable(current?.testingModeRenewalDeadline)}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="text-zinc-400">Refresh Token:</span>
            <span className={current?.hasRefreshToken ? 'text-emerald-400 font-semibold' : 'text-rose-400 font-semibold'}>
              {current?.hasRefreshToken ? 'Stored (Encrypted)' : 'Missing'}
            </span>
          </div>
        </div>

        {current?.diagnosticMessage && (
          <div
            className={`p-2 rounded-xl border text-[11px] ${
              liveOk
                ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-300'
                : 'bg-rose-500/10 border-rose-500/20 text-rose-300'
            }`}
          >
            {current.diagnosticMessage}
          </div>
        )}

        <div className="flex items-center justify-between gap-2 pt-1">
          <a
            href={reauthHref}
            className="text-[11px] font-semibold text-cyan-300 hover:text-cyan-200 underline"
          >
            Reauthorize {title.split(' ')[0]} Only
          </a>
          <button
            type="button"
            disabled={checkingService !== null}
            onClick={() => void onRunDiagnostics(svc?.service === 'youtube' ? 'youtube' : 'drive')}
            className="text-[11px] text-zinc-300 hover:text-white underline disabled:opacity-50"
          >
            Run Check
          </button>
        </div>
      </div>
    );
  };

  return (
    <div className={`rounded-3xl border p-6 space-y-5 ${borderAccent}`}>
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <Clock className="w-5 h-5 text-cyan-400" />
            <h3 className="text-base font-bold text-white">Google OAuth Renewal Manager</h3>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-zinc-800 text-zinc-200 border border-zinc-700">
              Consent Mode: {oauthHealth?.consentScreenMode === 'production' ? 'In Production' : 'External Testing (7-Day Grant Window)'}
            </span>
          </div>
          <p className="text-xs text-zinc-400 leading-relaxed">
            Monitors Google Drive and YouTube consent grants independently. Ordinary background access-token refreshes never reset the 7-day consent countdown; unhealthy grants never auto-disconnect either connection.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5 shrink-0">
          <a
            href="/api/auth/google/drive/authorize?flow=both"
            className="px-4 py-2.5 rounded-xl text-xs font-bold bg-cyan-600 hover:bg-cyan-500 text-white flex items-center gap-2 shadow-md shadow-cyan-600/20 transition-all"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Reauthorize Both Google Accounts</span>
          </a>
          <button
            type="button"
            disabled={checkingService !== null}
            onClick={() => void onRunDiagnostics('all')}
            className="px-3.5 py-2.5 rounded-xl text-xs font-semibold bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 flex items-center gap-1.5 transition-colors disabled:opacity-50"
          >
            <ShieldCheck className={`w-3.5 h-3.5 ${checkingService === 'all' ? 'animate-spin' : ''}`} />
            <span>{checkingService === 'all' ? 'Verifying Both...' : 'Verify Both (Read-Only)'}</span>
          </button>
        </div>
      </div>

      {/* Scheduled Cron Monitor Alert if failing */}
      {monitorCheck && !monitorCheck.ok && (
        <div
          role="alert"
          className="p-3.5 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs flex items-start gap-2.5"
        >
          <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
          <div>
            <p className="font-bold">Scheduled OAuth Monitoring Alert</p>
            <p className="mt-0.5 opacity-90">
              {monitorCheck.error || 'Scheduled OAuth renewal check failed.'} (Checked {formatIsoReadable(monitorCheck.checkedAt)})
            </p>
          </div>
        </div>
      )}

      {/* Guided Dual Reauthorization Stepper */}
      {reauthBothStep && (
        <div
          role="status"
          className="p-4 rounded-2xl bg-zinc-950/90 border border-cyan-500/40 space-y-3 text-xs"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-cyan-300 uppercase tracking-wider text-[11px]">
              Guided Reauthorization Workflow (Drive → YouTube → Live Verification)
            </span>
            {onDismissReauthFlow && (
              <button
                type="button"
                onClick={onDismissReauthFlow}
                className="text-zinc-400 hover:text-zinc-200 text-[11px]"
              >
                Close Guide
              </button>
            )}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px]">
            <div className={`p-2.5 rounded-xl border ${reauthBothStep === 'drive_failed' ? 'border-rose-500/40 bg-rose-500/10 text-rose-200' : 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'}`}>
              1. Google Drive Consent:{' '}
              <strong>
                {reauthBothStep === 'drive_failed' ? 'Action Needed' : 'Authorized ✓'}
              </strong>
            </div>
            <div
              className={`p-2.5 rounded-xl border ${
                reauthBothStep === 'verify_both'
                  ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-200'
                  : reauthBothStep === 'youtube_failed'
                  ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                  : 'border-cyan-500/40 bg-cyan-500/10 text-cyan-200'
              }`}
            >
              2. YouTube Consent:{' '}
              <strong>
                {reauthBothStep === 'verify_both'
                  ? 'Authorized ✓'
                  : reauthBothStep === 'youtube_failed'
                  ? 'Missing — Retry YouTube'
                  : 'Next Step'}
              </strong>
            </div>
            <div
              className={`p-2.5 rounded-xl border ${
                dualVerifyOutcome === 'verified'
                  ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-200'
                  : dualVerifyOutcome === 'partial_failure'
                  ? 'border-rose-500/40 bg-rose-500/10 text-rose-200'
                  : 'border-zinc-800 bg-zinc-900 text-zinc-300'
              }`}
            >
              3. Read-Only Verify:{' '}
              <strong>
                {dualVerifyOutcome === 'verified'
                  ? 'Both Confirmed ✓'
                  : dualVerifyOutcome === 'partial_failure'
                  ? 'Check Failing Service'
                  : reauthBothStep === 'verify_both'
                  ? 'Running...'
                  : 'Pending'}
              </strong>
            </div>
          </div>

          {reauthBothStep === 'youtube_next' && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <p className="text-zinc-200">
                Google Drive authorization succeeded and was saved. Continue with Step 2 to grant YouTube Shorts channel consent, then return here for read-only verification.
              </p>
              <a
                href="/api/auth/google/youtube/authorize?flow=both"
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold flex items-center gap-2 shrink-0 self-start sm:self-auto"
              >
                <span>Step 2: Authorize YouTube</span>
                <ArrowRight className="w-3.5 h-3.5" />
              </a>
            </div>
          )}

          {reauthBothStep === 'drive_failed' && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <p className="text-rose-200">
                Google Drive authorization did not complete. Your existing YouTube connection remains preserved. Authorize only Google Drive to continue.
              </p>
              <a
                href="/api/auth/google/drive/authorize?flow=both"
                className="px-4 py-2 rounded-xl bg-cyan-600 hover:bg-cyan-500 text-white font-bold shrink-0 self-start sm:self-auto"
              >
                Retry Drive Authorization
              </a>
            </div>
          )}

          {reauthBothStep === 'youtube_failed' && (
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pt-1">
              <p className="text-rose-200">
                Google Drive authorization succeeded and remains preserved, but YouTube consent was incomplete or missing a channel. Authorize only YouTube next.
              </p>
              <a
                href="/api/auth/google/youtube/authorize?flow=both"
                className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white font-bold shrink-0 self-start sm:self-auto"
              >
                Authorize Missing YouTube Account
              </a>
            </div>
          )}

          {reauthBothStep === 'verify_both' && dualVerifyOutcome === 'verified' && (
            <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 flex items-start gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Both Google Accounts Confirmed by Read-Only Diagnostics</p>
                <p className="mt-0.5">
                  Drive expires {formatIsoReadable(drive?.testingModeRenewalDeadline)} • YouTube expires{' '}
                  {formatIsoReadable(youtube?.testingModeRenewalDeadline)}.
                </p>
              </div>
            </div>
          )}

          {reauthBothStep === 'verify_both' && dualVerifyOutcome === 'partial_failure' && (
            <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200 flex items-start gap-2">
              <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold">Verification Detected a Missing or Failing Account</p>
                <p className="mt-0.5">
                  Healthy connections were preserved without disconnecting. Reauthorize only the service flagged in red below.
                </p>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Independent Connection Countdowns */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {renderServiceCard(
          drive,
          'Google Drive Backup',
          <HardDrive className="w-4 h-4 text-cyan-400" />,
          '/api/auth/google/drive/authorize'
        )}
        {renderServiceCard(
          youtube,
          'YouTube Shorts Publishing',
          <UploadCloud className="w-4 h-4 text-rose-400" />,
          '/api/auth/google/youtube/authorize'
        )}
      </div>

      {/* Testing -> In Production Investigation Summary + Notification Channels */}
      <div className="p-4 rounded-2xl bg-zinc-950/60 border border-zinc-800/80 text-[11px] text-zinc-300 space-y-2 leading-relaxed">
        <div className="flex items-center justify-between gap-2 flex-wrap">
          <span className="font-bold text-white flex items-center gap-1.5">
            <Info className="w-3.5 h-3.5 text-cyan-400" />
            Google Cloud OAuth Consent Path &amp; Notification Channels
          </span>
          <span className="text-zinc-400">
            Last Scheduled Monitor Check:{' '}
            {monitorCheck ? `${monitorCheck.ok ? 'OK' : 'Warning'} (${formatIsoReadable(monitorCheck.checkedAt)})` : 'Pending Next Cron Run'}
          </span>
        </div>
        <p className="text-zinc-400">
          Required scopes (<code className="text-zinc-200">drive.file</code>,{' '}
          <code className="text-zinc-200">youtube.upload</code>,{' '}
          <code className="text-zinc-200">youtube.readonly</code>) are classified by Google as <strong>Sensitive Scopes</strong>. Switching Google Cloud Console from <em>Testing</em> to <em>In Production</em> removes the 7-day Testing-mode refresh expiration (subject to Google&apos;s 6-month inactivity rule, revocation, and 100-token limit), but an unverified external app shows an &quot;Unverified App&quot; warning under a 100-user cap and post-2020 YouTube API projects require public homepage + privacy policy routes (currently absent; <code className="text-zinc-200">/</code> requires login), custom verified domain ownership, scope verification, and a YouTube API Compliance Audit to keep public uploads unrestricted.
        </p>
        <p className="text-zinc-400">
          Notifications active: <strong>In-Dashboard Renewal Banner</strong>, <strong>Persistent Settings OAuth Manager</strong>, and <strong>Cloudflare Cron Health Checks (7d / 5d / 48h / 24h / Expired)</strong>. Email alerts remain skipped unless an authorized email provider is configured on the Worker.
        </p>
      </div>
    </div>
  );
}
