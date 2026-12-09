'use client';

import React, { useState, useEffect, useCallback } from 'react';
import {
  KeyRound,
  Plus,
  Trash2,
  CheckCircle2,
  AlertTriangle,
  RefreshCw,
  Star,
  ExternalLink,
  ShieldCheck,
  DollarSign,
  Activity,
} from 'lucide-react';
import { ApifyAccountPublicDto } from '@/types';
import { fetchJsonWithTimeout } from '@/lib/apiClient';
import { formatApifyUsd } from '@/lib/utils';

export function ApifyAccountsSection() {
  const [accounts, setAccounts] = useState<ApifyAccountPublicDto[]>([]);
  const [envSecretConfigured, setEnvSecretConfigured] = useState(false);
  const [budgetSummary, setBudgetSummary] = useState<{
    hardMonthlyCeilingUsd: number;
    monthlySpentUsd: number;
    monthlyRemainingUsd: number;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Modal State
  const [isModalOpen, setIsModalOpen] = useState(false);
  const [modalError, setModalError] = useState<string | null>(null);
  const [accountName, setAccountName] = useState('');
  const [apiToken, setApiToken] = useState('');
  const [monthlyBudgetUsd, setMonthlyBudgetUsd] = useState('5.0');
  const [isDefault, setIsDefault] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [actionInProgress, setActionInProgress] = useState<string | null>(null);

  const fetchAccounts = useCallback(async () => {
    try {
      setLoading(true);
      const res = await fetchJsonWithTimeout<{
        success: boolean;
        accounts?: ApifyAccountPublicDto[];
        envSecretConfigured?: boolean;
        budgetSummary?: {
          hardMonthlyCeilingUsd: number;
          monthlySpentUsd: number;
          monthlyRemainingUsd: number;
        };
        error?: string;
      }>('/api/integrations/apify/accounts');

      if (res.ok && res.data?.success && res.data.accounts) {
        setAccounts(res.data.accounts);
        setEnvSecretConfigured(Boolean(res.data.envSecretConfigured));
        setBudgetSummary(res.data.budgetSummary || null);
        setError(null);
      } else {
        setError(res.error || res.data?.error || 'Failed to load Apify accounts');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  const handleSyncWorkerSecret = async () => {
    try {
      setActionInProgress('worker-secret');
      setError(null);
      setSuccessMsg(null);
      const res = await fetchJsonWithTimeout<{ success: boolean; message?: string; error?: string }>(
        '/api/integrations/apify/accounts',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ syncWorkerSecret: true, isDefault: true, monthlyBudgetUsd: 5.0 }),
        }
      );
      if (res.ok && res.data?.success) {
        setSuccessMsg(res.data.message || 'Worker secret APIFY_API_TOKEN synced into encrypted D1 account.');
        await fetchAccounts();
      } else {
        setError(res.error || res.data?.error || 'Failed to sync Worker secret APIFY_API_TOKEN.');
      }
    } finally {
      setActionInProgress(null);
    }
  };

  useEffect(() => {
    fetchAccounts();
  }, [fetchAccounts]);

  const handleConnect = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!apiToken.trim()) {
      setModalError('Apify API token is required.');
      return;
    }

    try {
      setSubmitting(true);
      setError(null);
      setModalError(null);
      setSuccessMsg(null);

      const res = await fetchJsonWithTimeout<{
        success: boolean;
        message?: string;
        account?: ApifyAccountPublicDto;
        error?: string;
      }>('/api/integrations/apify/accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          accountName: accountName.trim() || 'Apify Account',
          apiToken: apiToken.trim(),
          monthlyBudgetUsd: parseFloat(monthlyBudgetUsd) || 5.0,
          isDefault,
        }),
      });

      if (res.ok && res.data?.success) {
        setSuccessMsg(res.data.message || 'Apify account connected successfully.');
        setIsModalOpen(false);
        setModalError(null);
        setAccountName('');
        setApiToken('');
        setMonthlyBudgetUsd('5.0');
        setIsDefault(false);
        await fetchAccounts();
      } else {
        const errMsg = res.error || res.data?.error || 'Validation failed. Please check your token.';
        setModalError(errMsg);
        setError(errMsg);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSetDefault = async (id: string) => {
    try {
      setActionInProgress(id);
      const res = await fetchJsonWithTimeout<{ success: boolean; error?: string }>(
        `/api/integrations/apify/accounts/${id}/default`,
        { method: 'POST' }
      );
      if (res.ok && res.data?.success) {
        await fetchAccounts();
      } else {
        setError(res.error || res.data?.error || 'Failed to set default account');
      }
    } finally {
      setActionInProgress(null);
    }
  };

  const handleRevalidate = async (id: string) => {
    try {
      setActionInProgress(id);
      const res = await fetchJsonWithTimeout<{ success: boolean; message?: string; error?: string }>(
        `/api/integrations/apify/accounts/${id}/validate`,
        { method: 'POST' }
      );
      if (res.ok && res.data?.success) {
        setSuccessMsg(res.data.message || 'Account validated.');
        await fetchAccounts();
      } else {
        setError(res.error || res.data?.error || 'Validation failed');
      }
    } finally {
      setActionInProgress(null);
    }
  };

  const handleDisconnect = async (id: string, name: string) => {
    if (!confirm(`Are you sure you want to disconnect Apify account "${name}"?`)) return;

    try {
      setActionInProgress(id);
      const res = await fetchJsonWithTimeout<{ success: boolean; message?: string; error?: string }>(
        `/api/integrations/apify/accounts/${id}`,
        { method: 'DELETE' }
      );
      if (res.ok && res.data?.success) {
        setSuccessMsg(res.data.message || 'Account disconnected.');
        await fetchAccounts();
      } else {
        setError(res.error || res.data?.error || 'Failed to disconnect account');
      }
    } finally {
      setActionInProgress(null);
    }
  };

  return (
    <div className="bg-zinc-900/60 border border-zinc-800 rounded-3xl p-6 flex flex-col space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-2xl bg-amber-500/10 text-amber-400 flex items-center justify-center">
            <KeyRound className="w-5 h-5" />
          </div>
          <div>
            <h4 className="text-base font-bold text-white flex items-center gap-2">
              Apify Multi-Account Manager
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-500/10 text-emerald-400 border border-emerald-500/20">
                AES-256 Encrypted
              </span>
            </h4>
            <span className="text-xs text-zinc-400">
              Connect and manage independent Apify accounts for Instagram Reels scraping
            </span>
          </div>
        </div>

        <button
          onClick={() => {
            setModalError(null);
            setIsModalOpen(true);
          }}
          className="px-4 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-zinc-950 flex items-center justify-center gap-2 transition-all shadow-md shadow-amber-500/20"
        >
          <Plus className="w-4 h-4" />
          <span>Connect Apify Account</span>
        </button>
      </div>

      {error && (
        <div className="bg-rose-500/10 border border-rose-500/20 text-rose-400 px-4 py-3 rounded-2xl text-xs flex items-center gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {successMsg && (
        <div className="bg-emerald-500/10 border border-emerald-500/20 text-emerald-400 px-4 py-3 rounded-2xl text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0" />
          <span>{successMsg}</span>
        </div>
      )}

      {/* Workspace Budget & Secret Status Summary */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs bg-zinc-950/60 border border-zinc-800/80 rounded-2xl p-3.5">
        <div className="flex items-center justify-between sm:block">
          <span className="text-zinc-400 block">Monthly Hard Budget Cap</span>
          <span className="font-bold text-white mt-0.5 block">
            {formatApifyUsd(budgetSummary?.monthlySpentUsd ?? 0)} / ${(budgetSummary?.hardMonthlyCeilingUsd ?? 5).toFixed(2)} USD
          </span>
        </div>
        <div className="flex items-center justify-between sm:block">
          <span className="text-zinc-400 block">Remaining Budget</span>
          <span className="font-bold text-emerald-400 mt-0.5 block">
            {formatApifyUsd(budgetSummary?.monthlyRemainingUsd ?? 5)} USD
          </span>
        </div>
        <div className="flex items-center justify-between sm:block">
          <span className="text-zinc-400 block">Worker Secret (APIFY_API_TOKEN)</span>
          <span className={`font-semibold mt-0.5 block ${envSecretConfigured ? 'text-emerald-400' : 'text-amber-300'}`}>
            {envSecretConfigured ? 'Configured on Worker' : 'Not Set on Worker'}
          </span>
        </div>
      </div>

      {/* Account List */}
      <div className="space-y-3">
        {loading ? (
          <div className="py-8 text-center text-xs text-zinc-500 flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin" />
            <span>Loading connected accounts...</span>
          </div>
        ) : accounts.length === 0 ? (
          <div className="bg-amber-500/5 border border-amber-500/30 rounded-2xl p-6 text-center space-y-3">
            <KeyRound className="w-8 h-8 text-amber-400 mx-auto" />
            <div className="space-y-1 max-w-lg mx-auto">
              <p className="text-xs font-bold text-amber-200">
                One-Time Apify Credential Setup Required for Fallback &amp; Profile Recovery
              </p>
              <p className="text-[11px] text-zinc-300 leading-relaxed">
                Public Instagram URL probes are frequently rate-limited or login-gated. Enter your Apify API token once below (validated live against <code className="text-zinc-100">/v2/users/me</code> and stored AES-256-GCM encrypted with a strict $5.00/mo ceiling), or configure <code className="text-zinc-100">APIFY_API_TOKEN</code> via Wrangler secrets.
              </p>
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => {
                  setModalError(null);
                  setIsDefault(true);
                  setAccountName('Production Apify');
                  setIsModalOpen(true);
                }}
                className="px-4 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-zinc-950 inline-flex items-center gap-2 transition-all"
              >
                <Plus className="w-3.5 h-3.5" />
                <span>Enter Apify Token Once</span>
              </button>
              {envSecretConfigured && (
                <button
                  type="button"
                  disabled={actionInProgress === 'worker-secret'}
                  onClick={handleSyncWorkerSecret}
                  className="px-4 py-2 rounded-xl text-xs font-semibold bg-zinc-900 hover:bg-zinc-800 text-zinc-200 border border-zinc-700 inline-flex items-center gap-2"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${actionInProgress === 'worker-secret' ? 'animate-spin' : ''}`} />
                  <span>Sync Worker Secret Account</span>
                </button>
              )}
            </div>
          </div>
        ) : (
          accounts.map((acc) => (
            <div
              key={acc.id}
              className={`p-4 rounded-2xl border transition-all ${
                acc.is_default
                  ? 'bg-zinc-950/80 border-amber-500/40 shadow-sm shadow-amber-500/5'
                  : 'bg-zinc-950/40 border-zinc-800/80'
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="font-bold text-sm text-white">{acc.account_name}</span>
                    {acc.username && (
                      <span className="text-xs text-zinc-400">(@{acc.username})</span>
                    )}
                    {acc.is_default && (
                      <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-500/15 text-amber-400 border border-amber-500/30 flex items-center gap-1">
                        <Star className="w-3 h-3 fill-amber-400 text-amber-400" /> Default
                      </span>
                    )}
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                        acc.connection_status === 'CONNECTED'
                          ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/20'
                          : 'bg-rose-500/10 text-rose-400 border-rose-500/20'
                      }`}
                    >
                      {acc.connection_status}
                    </span>
                  </div>

                  <div className="flex items-center gap-4 text-xs text-zinc-400 flex-wrap">
                    <span className="font-mono text-[11px] text-zinc-300">{acc.token_preview}</span>
                    <span>Plan: <strong className="text-zinc-200">{acc.plan_type}</strong></span>
                    <span className="flex items-center gap-1">
                      <DollarSign className="w-3 h-3 text-zinc-400" />
                      Usage:{' '}
                      <strong className="text-zinc-200">
                        ${acc.current_month_usage_usd.toFixed(3)}
                      </strong>{' '}
                      / ${acc.monthly_budget_usd.toFixed(2)}{' '}
                      <span className="text-zinc-500">
                        (Remaining: ${Math.max(0, acc.monthly_budget_usd - acc.current_month_usage_usd).toFixed(3)})
                      </span>
                    </span>
                  </div>
                  {acc.last_error && (
                    <div className="mt-1.5 text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/20 rounded-lg px-2 py-1 break-words">
                      Last Apify Error: {acc.last_error}
                    </div>
                  )}
                </div>

                <div className="flex items-center gap-2 self-end sm:self-auto">
                  {!acc.is_default && (
                    <button
                      onClick={() => handleSetDefault(acc.id)}
                      disabled={actionInProgress === acc.id}
                      className="px-2.5 py-1.5 rounded-xl text-xs font-semibold bg-zinc-900 hover:bg-zinc-800 text-zinc-300 border border-zinc-800 transition-colors"
                      title="Set as primary scraper account"
                    >
                      Make Default
                    </button>
                  )}

                  <button
                    onClick={() => handleRevalidate(acc.id)}
                    disabled={actionInProgress === acc.id}
                    className="p-2 rounded-xl text-zinc-400 hover:text-zinc-200 bg-zinc-900 hover:bg-zinc-800 border border-zinc-800 transition-colors"
                    title="Re-verify token with Apify API"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${actionInProgress === acc.id ? 'animate-spin' : ''}`}
                    />
                  </button>

                  <button
                    onClick={() => handleDisconnect(acc.id, acc.account_name)}
                    disabled={actionInProgress === acc.id}
                    className="p-2 rounded-xl text-zinc-400 hover:text-rose-400 bg-zinc-900 hover:bg-rose-500/10 border border-zinc-800 hover:border-rose-500/30 transition-colors"
                    title="Disconnect account"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Add Account Modal */}
      {isModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Connect Apify Account"
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/70 backdrop-blur-sm"
        >
          <div className="bg-zinc-900 border border-zinc-800 rounded-3xl max-w-md w-full p-6 shadow-2xl space-y-4">
            <div className="flex items-center justify-between">
              <h3 className="text-base font-bold text-white flex items-center gap-2">
                <KeyRound className="w-5 h-5 text-amber-400" />
                Connect Apify Account
              </h3>
              <button
                type="button"
                aria-label="Close modal"
                onClick={() => {
                  setModalError(null);
                  setIsModalOpen(false);
                }}
                className="text-zinc-400 hover:text-white text-sm"
              >
                ✕
              </button>
            </div>

            <p className="text-xs text-zinc-400">
              Provide your personal or team Apify API token. It will be verified against Apify and encrypted at rest with AES-256-GCM.
            </p>

            <form onSubmit={handleConnect} className="space-y-4">
              <div>
                <label className="block text-xs font-semibold text-zinc-300 mb-1">
                  Account Name / Label
                </label>
                <input
                  type="text"
                  placeholder="e.g. Production Scraper (Free Plan)"
                  value={accountName}
                  onChange={(e) => setAccountName(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white placeholder-zinc-600 focus:outline-none focus:border-amber-500"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-zinc-300 mb-1">
                  Apify API Token <span className="text-rose-400">*</span>
                </label>
                <input
                  type="password"
                  placeholder="apify_api_••••••••••••••••"
                  value={apiToken}
                  onChange={(e) => setApiToken(e.target.value)}
                  required
                  className="w-full px-3.5 py-2.5 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white placeholder-zinc-600 font-mono focus:outline-none focus:border-amber-500"
                />
                <span className="text-[10px] text-zinc-500 mt-1 block">
                  Find your token at: Apify Console → Settings → Integrations → API tokens
                </span>
              </div>

              <div>
                <label className="block text-xs font-semibold text-zinc-300 mb-1">
                  Monthly Budget Limit (USD)
                </label>
                <input
                  type="number"
                  step="0.5"
                  min="0.5"
                  max="5"
                  value={monthlyBudgetUsd}
                  onChange={(e) => setMonthlyBudgetUsd(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl text-xs bg-zinc-950 border border-zinc-800 text-white focus:outline-none focus:border-amber-500"
                />
                <span className="text-[10px] text-zinc-500 mt-1 block">
                  Strictly capped at $5.00/month free-tier ceiling; scraping automatically pauses before exceeding this budget.
                </span>
              </div>

              <div className="flex items-center gap-2 pt-1">
                <input
                  type="checkbox"
                  id="setDefault"
                  checked={isDefault}
                  onChange={(e) => setIsDefault(e.target.checked)}
                  className="rounded border-zinc-700 bg-zinc-950 text-amber-500 focus:ring-0"
                />
                <label htmlFor="setDefault" className="text-xs text-zinc-300">
                  Set as default scraper account
                </label>
              </div>

              {modalError && (
                <div className="bg-rose-500/10 border border-rose-500/20 text-rose-400 px-3.5 py-2.5 rounded-xl text-xs flex items-center gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0" />
                  <span>{modalError}</span>
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-3">
                <button
                  type="button"
                  onClick={() => {
                    setModalError(null);
                    setIsModalOpen(false);
                  }}
                  className="px-4 py-2 rounded-xl text-xs font-medium text-zinc-400 hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-5 py-2 rounded-xl text-xs font-bold bg-amber-500 hover:bg-amber-400 text-zinc-950 flex items-center gap-2 transition-all"
                >
                  {submitting && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>{submitting ? 'Verifying...' : 'Save & Connect'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
