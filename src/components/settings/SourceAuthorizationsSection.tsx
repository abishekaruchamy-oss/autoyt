'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  ShieldCheck,
  ShieldAlert,
  Plus,
  Trash2,
  RefreshCw,
  CheckCircle2,
  Clock,
  ExternalLink,
} from 'lucide-react';
import {
  SourceAuthorization,
  SourceAuthorizationMethod,
  SourceAuthorizationScope,
} from '@/types';
import { authFetch } from '@/lib/clientAuthFetch';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { formatRelativeTime } from '@/lib/utils';

const SCOPE_LABELS: Record<SourceAuthorizationScope, string> = {
  CREATOR_CATALOG: 'Creator Catalog (All Authorized Reels from Handle)',
  EXPLICIT_SOURCE_HANDLE: 'Explicit Creator Source Handle',
  LICENSED_CATALOG: 'Licensed / Partner Catalog Scope',
};

const METHOD_LABELS: Record<SourceAuthorizationMethod, string> = {
  CREATOR_OWNED_CHANNEL: 'Creator-Owned Channel',
  WRITTEN_CREATOR_AGREEMENT: 'Written Creator Agreement',
  LICENSE_CONTRACT: 'License Contract',
  OPERATOR_ATTESTED_CATALOG_SCOPE: 'Operator-Attested Catalog Scope',
};

export function SourceAuthorizationsSection() {
  const [authorizations, setAuthorizations] = useState<SourceAuthorization[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const [sourceHandleOrUrl, setSourceHandleOrUrl] = useState('');
  const [authorizationScope, setAuthorizationScope] =
    useState<SourceAuthorizationScope>('CREATOR_CATALOG');
  const [authorizationMethod, setAuthorizationMethod] =
    useState<SourceAuthorizationMethod>('WRITTEN_CREATOR_AGREEMENT');
  const [auditEvidence, setAuditEvidence] = useState('');
  const [expiresAt, setExpiresAt] = useState('');
  const [approveWaitingJobs, setApproveWaitingJobs] = useState(true);

  const loadAuthorizations = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        authorizations?: SourceAuthorization[];
        error?: string;
      }>('/api/sources/authorizations');
      if (res.ok && res.data?.success && res.data.authorizations) {
        setAuthorizations(res.data.authorizations);
        setError(null);
      } else {
        setError(res.error || res.data?.error || 'Failed to load source authorizations.');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAuthorizations();
  }, [loadAuthorizations]);

  const handleAddAuthorization = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setFeedback(null);
    setSaving(true);
    try {
      const res = await authFetch('/api/sources/authorizations', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceHandleOrUrl,
          authorizationScope,
          authorizationMethod,
          auditEvidence,
          expiresAt: expiresAt.trim() || undefined,
          approveWaitingJobs,
          autoAdvance: false,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success) {
        const waitingCount = Array.isArray(data.approvedWaitingJobIds)
          ? data.approvedWaitingJobIds.length
          : 0;
        setFeedback(
          `Authorized @${data.authorization.source_handle} (${METHOD_LABELS[authorizationMethod]}).${
            waitingCount > 0 ? ` ${waitingCount} held Reel job(s) moved to RIGHTS_VALIDATED.` : ''
          }`
        );
        setSourceHandleOrUrl('');
        setAuditEvidence('');
        setExpiresAt('');
        await loadAuthorizations();
      } else {
        setError(data.error || 'Failed to save source authorization.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleRevoke = async (auth: SourceAuthorization) => {
    setError(null);
    setFeedback(null);
    setRevokingId(auth.id);
    try {
      const res = await authFetch(`/api/sources/authorizations?id=${encodeURIComponent(auth.id)}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: auth.id, reason: 'Operator revoked source in Settings' }),
      });
      const data = (await res.json().catch(() => ({}))) as any;
      if (res.ok && data.success) {
        setFeedback(`Revoked authorization for @${auth.source_handle}.`);
        await loadAuthorizations();
      } else {
        setError(data.error || 'Failed to revoke authorization.');
      }
    } finally {
      setRevokingId(null);
    }
  };

  const activeCount = authorizations.filter((a) => a.status === 'ACTIVE').length;

  return (
    <section
      aria-labelledby="source-authorizations-heading"
      className="bg-zinc-900/60 border border-zinc-800 rounded-3xl p-6 space-y-5"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-zinc-800 pb-4">
        <div className="flex items-start gap-3">
          <div className="w-10 h-10 rounded-xl bg-emerald-500/10 text-emerald-400 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <h3 id="source-authorizations-heading" className="text-lg font-bold text-white">
              Authorized Creator Sources &amp; Rights Setup
            </h3>
            <p className="text-xs text-zinc-400">
              One-time per-creator authorization so Reels from authorized handles process automatically without ticking a checkbox on every submission. Wildcard grants are forbidden; unauthorized or revoked sources hold safely in review.
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
            {activeCount} Active {activeCount === 1 ? 'Source' : 'Sources'}
          </span>
          <button
            type="button"
            onClick={loadAuthorizations}
            className="p-2 rounded-xl bg-zinc-950 hover:bg-zinc-800 border border-zinc-800 text-zinc-400 hover:text-white transition-colors"
            title="Refresh source authorizations"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-xl bg-rose-500/10 border border-rose-500/30 text-xs text-rose-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {feedback && (
        <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-xs text-emerald-200 flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{feedback}</span>
        </div>
      )}

      {/* Add / Update Scoped Source Authorization Form */}
      <form
        onSubmit={handleAddAuthorization}
        className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 bg-zinc-950/60 border border-zinc-800/80 rounded-2xl p-4"
      >
        <div className="space-y-1">
          <label htmlFor="auth-source-handle" className="text-[11px] font-semibold text-zinc-300 block">
            Creator Handle or Profile URL
          </label>
          <input
            id="auth-source-handle"
            type="text"
            placeholder="e.g. @zackdfilms or instagram.com/zackdfilms"
            value={sourceHandleOrUrl}
            onChange={(e) => setSourceHandleOrUrl(e.target.value)}
            required
            className="w-full bg-zinc-900 border border-zinc-700/80 rounded-xl px-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="space-y-1">
          <label htmlFor="auth-scope" className="text-[11px] font-semibold text-zinc-300 block">
            Authorization Scope
          </label>
          <select
            id="auth-scope"
            value={authorizationScope}
            onChange={(e) => setAuthorizationScope(e.target.value as SourceAuthorizationScope)}
            className="w-full bg-zinc-900 border border-zinc-700/80 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
          >
            {Object.entries(SCOPE_LABELS).map(([val, label]) => (
              <option key={val} value={val}>
                {label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor="auth-method" className="text-[11px] font-semibold text-zinc-300 block">
            Authorization Method
          </label>
          <select
            id="auth-method"
            value={authorizationMethod}
            onChange={(e) => setAuthorizationMethod(e.target.value as SourceAuthorizationMethod)}
            className="w-full bg-zinc-900 border border-zinc-700/80 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
          >
            {Object.entries(METHOD_LABELS).map(([val, label]) => (
              <option key={val} value={val}>
                {label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1">
          <label htmlFor="auth-expiry" className="text-[11px] font-semibold text-zinc-300 block">
            Optional Expiry (ISO / Date)
          </label>
          <input
            id="auth-expiry"
            type="date"
            value={expiresAt}
            onChange={(e) => setExpiresAt(e.target.value)}
            className="w-full bg-zinc-900 border border-zinc-700/80 rounded-xl px-3 py-2 text-xs text-white focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="md:col-span-2 lg:col-span-3 space-y-1">
          <label htmlFor="auth-evidence" className="text-[11px] font-semibold text-zinc-300 block">
            Audit Evidence / Permission Reference (Required)
          </label>
          <input
            id="auth-evidence"
            type="text"
            placeholder="e.g. Written creator license email 2026-12-01 / Channel owner verification"
            value={auditEvidence}
            onChange={(e) => setAuditEvidence(e.target.value)}
            required
            className="w-full bg-zinc-900 border border-zinc-700/80 rounded-xl px-3 py-2 text-xs text-white placeholder-zinc-500 focus:outline-none focus:border-emerald-500"
          />
        </div>

        <div className="flex flex-col justify-end gap-2">
          <label className="flex items-center gap-2 text-[11px] text-zinc-300 cursor-pointer">
            <input
              type="checkbox"
              checked={approveWaitingJobs}
              onChange={(e) => setApproveWaitingJobs(e.target.checked)}
              className="rounded border-zinc-600 bg-zinc-900 text-emerald-500"
            />
            <span>Release waiting Reels</span>
          </label>
          <button
            type="submit"
            disabled={saving || !sourceHandleOrUrl.trim() || !auditEvidence.trim()}
            className="w-full py-2 px-4 rounded-xl text-xs font-bold bg-emerald-600 hover:bg-emerald-500 text-white flex items-center justify-center gap-1.5 disabled:opacity-50 transition-colors"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{saving ? 'Authorizing...' : 'Authorize Source'}</span>
          </button>
        </div>
      </form>

      {/* Authorized Sources List */}
      <div className="space-y-2.5">
        {authorizations.length === 0 ? (
          <div className="p-4 rounded-2xl bg-zinc-950/40 border border-zinc-800/80 text-xs text-zinc-400">
            No scoped creator authorizations saved yet. Authorize a specific creator handle above to enable 1-step Reel submissions for that source.
          </div>
        ) : (
          authorizations.map((auth) => {
            const isExpired = Boolean(auth.expires_at && Date.parse(auth.expires_at) <= Date.now());
            const isRevoked = auth.status === 'REVOKED' || Boolean(auth.revoked_at);
            return (
              <div
                key={auth.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 rounded-2xl bg-zinc-950/60 border border-zinc-800/80 text-xs"
              >
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <a
                      href={auth.profile_url}
                      target="_blank"
                      rel="noreferrer"
                      className="font-bold text-white hover:text-cyan-300 inline-flex items-center gap-1"
                    >
                      @{auth.source_handle}
                      <ExternalLink className="w-3 h-3" />
                    </a>
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                        isRevoked
                          ? 'bg-rose-500/10 text-rose-300 border-rose-500/25'
                          : isExpired
                          ? 'bg-amber-500/10 text-amber-300 border-amber-500/25'
                          : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/25'
                      }`}
                    >
                      {isRevoked ? 'REVOKED' : isExpired ? 'EXPIRED' : 'ACTIVE'}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-300 text-[10px]">
                      {METHOD_LABELS[auth.authorization_method] || auth.authorization_method}
                    </span>
                    <span className="px-2 py-0.5 rounded bg-zinc-900 border border-zinc-800 text-zinc-400 text-[10px]">
                      {auth.authorization_scope}
                    </span>
                  </div>
                  <p className="text-[11px] text-zinc-300 break-words">
                    Evidence: {auth.audit_evidence}
                  </p>
                  <p className="text-[10px] text-zinc-500 flex flex-wrap items-center gap-2">
                    <span>Operator: {auth.operator_identity}</span>
                    <span>•</span>
                    <span>Created {formatRelativeTime(auth.created_at)}</span>
                    {auth.expires_at && (
                      <>
                        <span>•</span>
                        <span className="inline-flex items-center gap-1">
                          <Clock className="w-2.5 h-2.5" /> Expires {auth.expires_at.slice(0, 10)}
                        </span>
                      </>
                    )}
                    {auth.revoked_at && (
                      <>
                        <span>•</span>
                        <span className="text-rose-400">Revoked {formatRelativeTime(auth.revoked_at)}</span>
                      </>
                    )}
                  </p>
                </div>

                {!isRevoked && (
                  <button
                    type="button"
                    disabled={revokingId === auth.id}
                    onClick={() => handleRevoke(auth)}
                    className="self-start sm:self-center shrink-0 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/25 text-[11px] font-semibold disabled:opacity-50"
                  >
                    <Trash2 className="w-3 h-3" />
                    <span>{revokingId === auth.id ? 'Revoking...' : 'Revoke'}</span>
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
    </section>
  );
}
