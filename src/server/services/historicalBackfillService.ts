/**
 * historicalBackfillService.ts
 * AutoShorts HISTORICAL_BACKFILL Workflow Orchestrator
 *
 * Capabilities:
 * 1. Worker-safe async Start + Poll lifecycle (no 20-60s blocking POST requests).
 * 2. Persistent cursor tracking in Cloudflare D1 with stale-RUN recovery TTL.
 * 3. Atomic duplicate-start guard & idempotent run completion via apify_webhook_events.
 * 4. Master database deduplication against NEW_REEL_MONITOR.
 * 5. Strict budget protection ($5.00/month hard cap, stops before exceeding).
 */

import { randomUUID } from 'node:crypto';
import { Repository } from '../db/repository';
import { ApifyService } from './apifyService';
import { decryptToken } from '@/lib/crypto';
import { NewReelMonitorService } from './newReelMonitorService';
import { HistoricalBackfillCursor, InstagramSource, ApifyAccount, ApifyWebhookEvent } from '@/types';

export const BACKFILL_RUN_TTL_MS = 5 * 60 * 1000; // 5 minutes for tracked Apify runs
export const BACKFILL_UNTRACKED_TTL_MS = 60 * 1000; // 60 seconds when RUNNING has no active run record

export interface HistoricalBackfillBatchResult {
  success: boolean;
  sourceId: string;
  sourceUsername: string;
  cursorPosition?: string | null;
  oldestTimestampReached?: string | null;
  itemsInBatch: number;
  newlyDiscoveredCount: number;
  alreadyExistedCount: number;
  accumulatedCostUsd: number;
  status: 'IDLE' | 'RUNNING' | 'PAUSED' | 'COMPLETED' | 'FAILED';
  error?: string;
}

export interface BackfillStartResult {
  success: boolean;
  status: 'STARTED' | 'PAUSED' | 'FAILED';
  sourceId: string;
  sourceUsername: string;
  runId?: string;
  datasetId?: string;
  startedAt?: string;
  reusedActiveRun?: boolean;
  cursor?: HistoricalBackfillCursor;
  error?: string;
}

export interface BackfillPollResult {
  success: boolean;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED' | 'IDLE' | 'PAUSED';
  sourceId: string;
  sourceUsername: string;
  runId?: string;
  apifyStatus?: string;
  startedAt?: string;
  discoveredCount: number;
  alreadyExistedCount: number;
  itemsInBatch: number;
  batchesProcessed: number;
  accumulatedCostUsd: number;
  oldestTimestampReached?: string | null;
  cursorStatus: HistoricalBackfillCursor['status'];
  cursor?: HistoricalBackfillCursor;
  alreadyProcessed?: boolean;
  staleRecovered?: boolean;
  error?: string;
}

function parseStartedAtFromEvent(evt: ApifyWebhookEvent | null, fallbackIso?: string | null): string {
  if (evt?.payload_json) {
    try {
      const parsed = JSON.parse(evt.payload_json);
      if (typeof parsed?.startedAt === 'string' && parsed.startedAt) {
        return parsed.startedAt;
      }
    } catch {
      // ignore malformed payload_json
    }
  }
  return evt?.received_at || fallbackIso || new Date().toISOString();
}

export class HistoricalBackfillService {
  /**
   * Initializes or fetches the persistent backfill cursor for a given source.
   */
  static async getOrCreateCursor(sourceId: string, batchSize: number = 100): Promise<HistoricalBackfillCursor> {
    let cursor = await Repository.getHistoricalBackfillCursor(sourceId);
    if (!cursor) {
      const nowIso = new Date().toISOString();
      cursor = {
        source_id: sourceId,
        cursor_position: null,
        last_scraped_timestamp: null,
        oldest_timestamp_reached: null,
        status: 'IDLE',
        batch_size: batchSize,
        total_discovered_count: 0,
        total_archived_count: 0,
        current_batch_count: 0,
        max_cost_limit_usd: 5.0,
        accumulated_cost_usd: 0.0,
        created_at: nowIso,
        updated_at: nowIso,
      };
      await Repository.saveHistoricalBackfillCursor(cursor);
    }
    return cursor;
  }

  /**
   * Resolves the cursor and safely recovers stale RUNNING states that lack an active run
   * or have exceeded the 5-minute TTL.
   */
  static async recoverStaleRunningCursor(
    sourceId: string,
    nowMs: number = Date.now()
  ): Promise<{
    cursor: HistoricalBackfillCursor;
    activeEvent: ApifyWebhookEvent | null;
    recovered: boolean;
  }> {
    const cursor = await this.getOrCreateCursor(sourceId);
    const activeEvent = await Repository.getActiveHistoricalBackfillEvent(sourceId);

    if (cursor.status !== 'RUNNING') {
      if (activeEvent) {
        const startedAt = parseStartedAtFromEvent(activeEvent, cursor.last_run_at || cursor.updated_at);
        const ageMs = Math.max(0, nowMs - Date.parse(startedAt));
        if (ageMs > BACKFILL_RUN_TTL_MS && activeEvent.event_id) {
          await Repository.updateApifyWebhookStatus(
            activeEvent.event_id,
            'FAILED',
            'Stale backfill event expired after 5-minute TTL.'
          );
          return { cursor, activeEvent: null, recovered: false };
        }
        return {
          cursor: {
            ...cursor,
            active_run_id: activeEvent.run_id || null,
            started_at: startedAt,
          },
          activeEvent,
          recovered: false,
        };
      }
      return { cursor, activeEvent: null, recovered: false };
    }

    const nowIso = new Date(nowMs).toISOString();
    if (activeEvent && activeEvent.run_id) {
      const startedAt = parseStartedAtFromEvent(activeEvent, cursor.last_run_at || cursor.updated_at);
      const startedMs = Date.parse(startedAt);
      const ageMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : BACKFILL_RUN_TTL_MS + 1;

      if (ageMs <= BACKFILL_RUN_TTL_MS) {
        return {
          cursor: {
            ...cursor,
            active_run_id: activeEvent.run_id,
            started_at: startedAt,
          },
          activeEvent,
          recovered: false,
        };
      }

      if (activeEvent.event_id) {
        await Repository.updateApifyWebhookStatus(
          activeEvent.event_id,
          'FAILED',
          'Recovered from stale RUNNING backfill run (exceeded 5m TTL).'
        );
      }
      const recoveredCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'IDLE',
        last_error: 'Previous backfill run timed out after 5 minutes and was safely recovered. Ready for retry.',
        active_run_id: null,
        started_at: null,
        stale_recovered: true,
        updated_at: nowIso,
      };
      await Repository.saveHistoricalBackfillCursor(recoveredCursor);
      return { cursor: recoveredCursor, activeEvent: null, recovered: true };
    }

    // RUNNING cursor with no active tracked event (e.g., interrupted legacy request)
    const refIso = cursor.last_run_at || cursor.updated_at;
    const refMs = Date.parse(refIso);
    const ageMs = Number.isFinite(refMs) ? Math.max(0, nowMs - refMs) : BACKFILL_UNTRACKED_TTL_MS + 1;

    if (ageMs > BACKFILL_UNTRACKED_TTL_MS) {
      const recoveredCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'IDLE',
        last_error: 'Recovered from stale RUNNING state (previous request interrupted before tracking runId). Ready to retry.',
        active_run_id: null,
        started_at: null,
        stale_recovered: true,
        updated_at: nowIso,
      };
      await Repository.saveHistoricalBackfillCursor(recoveredCursor);
      return { cursor: recoveredCursor, activeEvent: null, recovered: true };
    }

    return {
      cursor: {
        ...cursor,
        active_run_id: null,
        started_at: refIso,
      },
      activeEvent: null,
      recovered: false,
    };
  }

  /**
   * Public cursor reader that automatically heals stale RUNNING states on fetch.
   */
  static async getCursorWithRecovery(
    sourceId: string,
    nowMs: number = Date.now()
  ): Promise<HistoricalBackfillCursor> {
    const { cursor } = await this.recoverStaleRunningCursor(sourceId, nowMs);
    return cursor;
  }

  private static async resolveApifyAccount(source: InstagramSource): Promise<ApifyAccount | null> {
    if (source.assigned_apify_account_id) {
      const assigned = await Repository.getApifyAccount(source.assigned_apify_account_id);
      if (assigned) return assigned;
    }
    return Repository.getDefaultApifyAccount();
  }

  /**
   * Worker-safe async starter: starts an Apify backfill actor run and returns quickly (< 3s)
   * with `{ status: 'STARTED', runId }`, reusing an already active non-stale run if present.
   */
  static async startBackfillBatch(
    sourceId: string,
    options: {
      batchSize?: number;
      maxCostLimitUsd?: number;
      untilDate?: string;
      fetchFn?: typeof fetch;
      nowMs?: number;
    } = {}
  ): Promise<BackfillStartResult> {
    const nowMs = options.nowMs ?? Date.now();
    const source = await Repository.getInstagramSource(sourceId);
    if (!source) {
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: 'unknown',
        error: 'Instagram source not found.',
      };
    }

    const { cursor, activeEvent } = await this.recoverStaleRunningCursor(sourceId, nowMs);

    if (cursor.status === 'PAUSED') {
      return {
        success: false,
        status: 'PAUSED',
        sourceId,
        sourceUsername: source.username,
        cursor,
        error: 'Backfill is currently paused. Resume it to continue.',
      };
    }

    // Duplicate click / concurrent request guard: reuse active run instead of double-charging Apify
    if (cursor.status === 'RUNNING' && activeEvent?.run_id) {
      const startedAt = parseStartedAtFromEvent(activeEvent, cursor.last_run_at || cursor.updated_at);
      return {
        success: true,
        status: 'STARTED',
        sourceId,
        sourceUsername: source.username,
        runId: activeEvent.run_id,
        datasetId: activeEvent.dataset_id || undefined,
        startedAt,
        reusedActiveRun: true,
        cursor: {
          ...cursor,
          active_run_id: activeEvent.run_id,
          started_at: startedAt,
        },
      };
    }

    // Check cursor & monthly Apify budget limits ($5.00 hard ceiling)
    const costLimit = Math.min(
      options.maxCostLimitUsd ?? 5.0,
      cursor.max_cost_limit_usd || 5.0,
      5.0
    );
    if (cursor.accumulated_cost_usd >= costLimit) {
      cursor.status = 'PAUSED';
      cursor.last_error = `Budget limit ($${costLimit.toFixed(2)}) reached. Backfill paused to prevent charges.`;
      cursor.updated_at = new Date(nowMs).toISOString();
      await Repository.saveHistoricalBackfillCursor(cursor);
      return {
        success: false,
        status: 'PAUSED',
        sourceId,
        sourceUsername: source.username,
        cursor,
        error: cursor.last_error,
      };
    }

    const apifyAccount = await this.resolveApifyAccount(source);
    if (!apifyAccount) {
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        cursor,
        error: 'No active Apify account configured for historical backfill.',
      };
    }

    const budgetSummary = await Repository.getApifyMonthlyBudgetSummary(apifyAccount.id);
    const effectiveAccountBudget = Math.min(apifyAccount.monthly_budget_usd || 5.0, 5.0);
    const currentAccountSpent = Math.max(apifyAccount.current_month_usage_usd || 0, budgetSummary.accountSpentUsd);
    if (currentAccountSpent >= effectiveAccountBudget || budgetSummary.monthlySpentUsd >= 5.0) {
      cursor.status = 'PAUSED';
      cursor.last_error = `Monthly Apify account budget reached ($${currentAccountSpent.toFixed(2)} / $${effectiveAccountBudget.toFixed(2)}). Backfill paused to prevent charges.`;
      cursor.updated_at = new Date(nowMs).toISOString();
      await Repository.saveHistoricalBackfillCursor(cursor);
      return {
        success: false,
        status: 'PAUSED',
        sourceId,
        sourceUsername: source.username,
        cursor,
        error: cursor.last_error,
      };
    }

    const nowIso = new Date(nowMs).toISOString();
    const claimed = await Repository.tryClaimBackfillStart(sourceId, nowIso);
    if (!claimed) {
      // Another isolate claimed start concurrently; re-read active run and reuse it
      const existingActive = await Repository.getActiveHistoricalBackfillEvent(sourceId);
      const latestCursor = await this.getOrCreateCursor(sourceId);
      if (existingActive?.run_id) {
        const startedAt = parseStartedAtFromEvent(existingActive, latestCursor.last_run_at || nowIso);
        return {
          success: true,
          status: 'STARTED',
          sourceId,
          sourceUsername: source.username,
          runId: existingActive.run_id,
          datasetId: existingActive.dataset_id || undefined,
          startedAt,
          reusedActiveRun: true,
          cursor: {
            ...latestCursor,
            active_run_id: existingActive.run_id,
            started_at: startedAt,
          },
        };
      }
      return {
        success: false,
        status: latestCursor.status === 'PAUSED' ? 'PAUSED' : 'FAILED',
        sourceId,
        sourceUsername: source.username,
        cursor: latestCursor,
        error:
          latestCursor.status === 'RUNNING'
            ? 'A historical backfill run is already starting. Please retry in a few seconds.'
            : 'Unable to claim historical backfill lock.',
      };
    }

    const plainToken = decryptToken(apifyAccount.encrypted_api_token);
    const actorId = source.scraper_actor_id || 'apify/instagram-scraper';
    const batchSize = Math.max(1, Math.min(200, Number(options.batchSize || cursor.batch_size || 50)));

    const scraperInput: Record<string, any> = {
      directUrls: [source.profile_url],
      resultsType: 'reels',
      resultsLimit: batchSize,
    };

    const effectiveUntilDate = options.untilDate || cursor.oldest_timestamp_reached;
    if (effectiveUntilDate) {
      scraperInput.untilDate = effectiveUntilDate;
    }

    try {
      const run = await ApifyService.startActorRun(plainToken, actorId, scraperInput, {
        fetchFn: options.fetchFn,
      });

      const eventId = `backfill_${run.runId}`;
      await Repository.recordApifyWebhookEvent({
        id: `evt_${randomUUID()}`,
        event_id: eventId,
        apify_account_id: apifyAccount.id,
        event_type: 'HISTORICAL_BACKFILL_ACTIVE',
        run_id: run.runId,
        actor_id: actorId,
        dataset_id: run.defaultDatasetId,
        payload_json: JSON.stringify({
          sourceId,
          batchSize,
          startedAt: nowIso,
        }),
        processing_status: 'PENDING',
        reels_discovered_count: 0,
        received_at: nowIso,
      });

      const updatedCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'RUNNING',
        batch_size: batchSize,
        last_run_at: nowIso,
        last_error: null,
        active_run_id: run.runId,
        started_at: nowIso,
        updated_at: nowIso,
      };
      await Repository.saveHistoricalBackfillCursor(updatedCursor);

      return {
        success: true,
        status: 'STARTED',
        sourceId,
        sourceUsername: source.username,
        runId: run.runId,
        datasetId: run.defaultDatasetId,
        startedAt: nowIso,
        reusedActiveRun: false,
        cursor: updatedCursor,
      };
    } catch (err: any) {
      const failedCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'FAILED',
        last_error: err?.message || 'Failed to start Apify historical backfill run.',
        active_run_id: null,
        started_at: null,
        updated_at: new Date().toISOString(),
      };
      await Repository.saveHistoricalBackfillCursor(failedCursor);

      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        cursor: failedCursor,
        error: failedCursor.last_error || undefined,
      };
    }
  }

  /**
   * Lightweight poll endpoint worker:
   * - If Apify run is READY / RUNNING -> returns { status: 'RUNNING' } quickly.
   * - If SUCCEEDED -> claims run idempotently, ingests dataset items into master_reels,
   *   updates cursor/batches/cost in D1, clears RUNNING, and returns { status: 'COMPLETED', ... }.
   * - If FAILED / ABORTED / TIMED-OUT or expired past 5m TTL -> clears RUNNING with real error.
   */
  static async pollBackfillRun(
    sourceId: string,
    options: {
      runId?: string;
      fetchFn?: typeof fetch;
      nowMs?: number;
    } = {}
  ): Promise<BackfillPollResult> {
    const nowMs = options.nowMs ?? Date.now();
    const source = await Repository.getInstagramSource(sourceId);
    if (!source) {
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: 'unknown',
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: 0,
        accumulatedCostUsd: 0,
        cursorStatus: 'FAILED',
        error: 'Instagram source not found.',
      };
    }

    const { cursor, activeEvent, recovered } = await this.recoverStaleRunningCursor(sourceId, nowMs);
    const targetRunId = options.runId?.trim() || activeEvent?.run_id || cursor.active_run_id || undefined;

    if (!targetRunId) {
      return {
        success: recovered || cursor.status !== 'FAILED',
        status: cursor.status === 'PAUSED' ? 'PAUSED' : cursor.status === 'FAILED' ? 'FAILED' : 'IDLE',
        sourceId,
        sourceUsername: source.username,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: cursor.current_batch_count,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        oldestTimestampReached: cursor.oldest_timestamp_reached,
        cursorStatus: cursor.status,
        cursor,
        staleRecovered: recovered,
        error: recovered ? cursor.last_error || undefined : undefined,
      };
    }

    const eventId = `backfill_${targetRunId}`;
    const trackedEvent = await Repository.getApifyWebhookEvent(eventId);

    // Idempotent replay if already processed by another poll request
    if (trackedEvent?.processing_status === 'PROCESSED') {
      return {
        success: true,
        status: 'COMPLETED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        discoveredCount: Number(trackedEvent.reels_discovered_count || 0),
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: cursor.current_batch_count,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        oldestTimestampReached: cursor.oldest_timestamp_reached,
        cursorStatus: cursor.status,
        cursor,
        alreadyProcessed: true,
      };
    }

    if (trackedEvent?.processing_status === 'FAILED') {
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: cursor.current_batch_count,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        oldestTimestampReached: cursor.oldest_timestamp_reached,
        cursorStatus: cursor.status,
        cursor,
        error: trackedEvent.error_details || cursor.last_error || 'Historical backfill run failed.',
      };
    }

    const apifyAccount = await this.resolveApifyAccount(source);
    if (!apifyAccount) {
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: cursor.current_batch_count,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        cursorStatus: cursor.status,
        cursor,
        error: 'No active Apify account configured for historical backfill.',
      };
    }

    const plainToken = decryptToken(apifyAccount.encrypted_api_token);
    const startedAt = parseStartedAtFromEvent(trackedEvent, cursor.last_run_at || cursor.updated_at);
    const startedMs = Date.parse(startedAt);
    const ageMs = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;

    let runStatus;
    try {
      runStatus = await ApifyService.getRunStatus(plainToken, targetRunId, options.fetchFn);
    } catch (err: any) {
      // Surface real Apify API error and unblock stuck cursor cleanly
      const errMsg = err?.message || 'Failed to check Apify backfill run status.';
      await Repository.updateApifyWebhookStatus(eventId, 'FAILED', errMsg);
      const failedCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'FAILED',
        last_error: errMsg,
        active_run_id: null,
        started_at: null,
        updated_at: new Date(nowMs).toISOString(),
      };
      await Repository.saveHistoricalBackfillCursor(failedCursor);
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: failedCursor.current_batch_count,
        accumulatedCostUsd: failedCursor.accumulated_cost_usd,
        cursorStatus: failedCursor.status,
        cursor: failedCursor,
        error: errMsg,
      };
    }

    if (runStatus.status === 'RUNNING' || runStatus.status === 'READY') {
      if (ageMs > BACKFILL_RUN_TTL_MS) {
        const errMsg = `Apify backfill run ${targetRunId} exceeded 5m timeout (${runStatus.status}). Cursor recovered for retry.`;
        await Repository.updateApifyWebhookStatus(eventId, 'FAILED', errMsg);
        const recoveredCursor: HistoricalBackfillCursor = {
          ...cursor,
          status: 'IDLE',
          last_error: errMsg,
          active_run_id: null,
          started_at: null,
          stale_recovered: true,
          updated_at: new Date(nowMs).toISOString(),
        };
        await Repository.saveHistoricalBackfillCursor(recoveredCursor);
        return {
          success: false,
          status: 'IDLE',
          sourceId,
          sourceUsername: source.username,
          runId: targetRunId,
          apifyStatus: runStatus.status,
          discoveredCount: 0,
          alreadyExistedCount: 0,
          itemsInBatch: 0,
          batchesProcessed: recoveredCursor.current_batch_count,
          accumulatedCostUsd: recoveredCursor.accumulated_cost_usd,
          cursorStatus: recoveredCursor.status,
          cursor: recoveredCursor,
          staleRecovered: true,
          error: errMsg,
        };
      }

      return {
        success: true,
        status: 'RUNNING',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        apifyStatus: runStatus.status,
        startedAt,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: cursor.current_batch_count,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        oldestTimestampReached: cursor.oldest_timestamp_reached,
        cursorStatus: cursor.status,
        cursor: {
          ...cursor,
          active_run_id: targetRunId,
          started_at: startedAt,
        },
      };
    }

    if (runStatus.status !== 'SUCCEEDED') {
      const errMsg = `Apify backfill run ${targetRunId} ended with status ${runStatus.status}.`;
      await Repository.updateApifyWebhookStatus(eventId, 'FAILED', errMsg);
      const failedCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'FAILED',
        last_error: errMsg,
        active_run_id: null,
        started_at: null,
        updated_at: new Date(nowMs).toISOString(),
      };
      await Repository.saveHistoricalBackfillCursor(failedCursor);
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        apifyStatus: runStatus.status,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: failedCursor.current_batch_count,
        accumulatedCostUsd: failedCursor.accumulated_cost_usd,
        cursorStatus: failedCursor.status,
        cursor: failedCursor,
        error: errMsg,
      };
    }

    // Atomic claim prevents concurrent polls from double-ingesting or double-counting batches
    if (trackedEvent) {
      const claimed = await Repository.claimPendingBackfillEvent(eventId, new Date(nowMs).toISOString());
      if (!claimed) {
        const latestEvent = await Repository.getApifyWebhookEvent(eventId);
        const latestCursor = await this.getOrCreateCursor(sourceId);
        return {
          success: true,
          status: 'COMPLETED',
          sourceId,
          sourceUsername: source.username,
          runId: targetRunId,
          apifyStatus: runStatus.status,
          discoveredCount: Number(latestEvent?.reels_discovered_count || 0),
          alreadyExistedCount: 0,
          itemsInBatch: 0,
          batchesProcessed: latestCursor.current_batch_count,
          accumulatedCostUsd: latestCursor.accumulated_cost_usd,
          oldestTimestampReached: latestCursor.oldest_timestamp_reached,
          cursorStatus: latestCursor.status,
          cursor: latestCursor,
          alreadyProcessed: true,
        };
      }
    }

    const datasetId = runStatus.defaultDatasetId || trackedEvent?.dataset_id;
    if (!datasetId) {
      const errMsg = `Apify backfill run ${targetRunId} succeeded without a defaultDatasetId.`;
      await Repository.updateApifyWebhookStatus(eventId, 'FAILED', errMsg);
      const failedCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'FAILED',
        last_error: errMsg,
        active_run_id: null,
        started_at: null,
        updated_at: new Date(nowMs).toISOString(),
      };
      await Repository.saveHistoricalBackfillCursor(failedCursor);
      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        apifyStatus: runStatus.status,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: failedCursor.current_batch_count,
        accumulatedCostUsd: failedCursor.accumulated_cost_usd,
        cursorStatus: failedCursor.status,
        cursor: failedCursor,
        error: errMsg,
      };
    }

    let payloadBatchSize = cursor.batch_size || 50;
    if (trackedEvent?.payload_json) {
      try {
        const parsed = JSON.parse(trackedEvent.payload_json);
        if (parsed?.batchSize) payloadBatchSize = Number(parsed.batchSize) || payloadBatchSize;
      } catch {
        // ignore
      }
    }

    try {
      const items = await ApifyService.getDatasetItems(plainToken, datasetId, {
        limit: payloadBatchSize,
        fetchFn: options.fetchFn,
      });

      const batchCost =
        typeof runStatus.usageTotalUsd === 'number' && runStatus.usageTotalUsd > 0
          ? runStatus.usageTotalUsd
          : 0.003 * items.length;
      const newAccumulatedCost = Number((cursor.accumulated_cost_usd + batchCost).toFixed(4));

      const discovery = await NewReelMonitorService.processDatasetItems(items, {
        source,
        apifyAccountId: apifyAccount.id,
        runId: targetRunId,
        datasetId,
        workflow: 'HISTORICAL_BACKFILL',
      });

      if (!discovery.success && discovery.error) {
        await Repository.updateApifyWebhookStatus(eventId, 'FAILED', discovery.error, 0);
        const failedCursor: HistoricalBackfillCursor = {
          ...cursor,
          status: 'FAILED',
          last_error: discovery.error,
          active_run_id: null,
          started_at: null,
          updated_at: new Date(nowMs).toISOString(),
        };
        await Repository.saveHistoricalBackfillCursor(failedCursor);
        return {
          success: false,
          status: 'FAILED',
          sourceId,
          sourceUsername: source.username,
          runId: targetRunId,
          apifyStatus: runStatus.status,
          discoveredCount: 0,
          alreadyExistedCount: discovery.alreadyExistedCount,
          itemsInBatch: items.length,
          batchesProcessed: failedCursor.current_batch_count,
          accumulatedCostUsd: failedCursor.accumulated_cost_usd,
          cursorStatus: failedCursor.status,
          cursor: failedCursor,
          error: discovery.error,
        };
      }

      let oldestInBatch: string | null = null;
      for (const item of items) {
        if (item.timestamp && (!oldestInBatch || item.timestamp < oldestInBatch)) {
          oldestInBatch = item.timestamp;
        }
      }

      const isExhausted =
        items.length === 0 || (items.length < payloadBatchSize && discovery.newlyDiscoveredCount === 0);

      const completedIso = new Date().toISOString();
      const updatedCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: isExhausted ? 'COMPLETED' : 'IDLE',
        cursor_position: oldestInBatch || cursor.cursor_position,
        oldest_timestamp_reached: oldestInBatch || cursor.oldest_timestamp_reached,
        last_scraped_timestamp: completedIso,
        last_run_at: completedIso,
        total_discovered_count: cursor.total_discovered_count + discovery.newlyDiscoveredCount,
        current_batch_count: cursor.current_batch_count + 1,
        accumulated_cost_usd: newAccumulatedCost,
        last_error: null,
        active_run_id: null,
        started_at: null,
        updated_at: completedIso,
      };
      await Repository.saveHistoricalBackfillCursor(updatedCursor);

      if (trackedEvent) {
        await Repository.updateApifyWebhookStatus(
          eventId,
          'PROCESSED',
          undefined,
          discovery.newlyDiscoveredCount
        );
      }

      await Repository.recordApifyUsage({
        id: `usage_${randomUUID()}`,
        apify_account_id: apifyAccount.id,
        run_id: targetRunId,
        actor_id: source.scraper_actor_id || 'apify/instagram-scraper',
        workflow_type: 'HISTORICAL_BACKFILL',
        charge_usd: batchCost,
        dataset_items_count: items.length,
        duration_seconds: runStatus.stats?.runTimeSecs ?? null,
        recorded_at: completedIso,
      });

      return {
        success: true,
        status: 'COMPLETED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        apifyStatus: runStatus.status,
        discoveredCount: discovery.newlyDiscoveredCount,
        alreadyExistedCount: discovery.alreadyExistedCount,
        itemsInBatch: items.length,
        batchesProcessed: updatedCursor.current_batch_count,
        accumulatedCostUsd: updatedCursor.accumulated_cost_usd,
        oldestTimestampReached: updatedCursor.oldest_timestamp_reached,
        cursorStatus: updatedCursor.status,
        cursor: updatedCursor,
      };
    } catch (err: any) {
      const errMsg = err?.message || 'Failed to ingest historical backfill dataset.';
      await Repository.updateApifyWebhookStatus(eventId, 'FAILED', errMsg);
      const failedCursor: HistoricalBackfillCursor = {
        ...cursor,
        status: 'FAILED',
        last_error: errMsg,
        active_run_id: null,
        started_at: null,
        updated_at: new Date().toISOString(),
      };
      await Repository.saveHistoricalBackfillCursor(failedCursor);

      return {
        success: false,
        status: 'FAILED',
        sourceId,
        sourceUsername: source.username,
        runId: targetRunId,
        apifyStatus: runStatus.status,
        discoveredCount: 0,
        alreadyExistedCount: 0,
        itemsInBatch: 0,
        batchesProcessed: failedCursor.current_batch_count,
        accumulatedCostUsd: failedCursor.accumulated_cost_usd,
        cursorStatus: failedCursor.status,
        cursor: failedCursor,
        error: errMsg,
      };
    }
  }

  /**
   * Synchronous convenience wrapper retained for internal callers and unit tests.
   * HTTP routes should call startBackfillBatch() + pollBackfillRun() separately.
   */
  static async executeBackfillBatch(
    sourceId: string,
    options: {
      batchSize?: number;
      maxCostLimitUsd?: number;
      untilDate?: string;
      fetchFn?: typeof fetch;
    } = {}
  ): Promise<HistoricalBackfillBatchResult> {
    const start = await this.startBackfillBatch(sourceId, options);
    if (!start.success || !start.runId) {
      return {
        success: false,
        sourceId,
        sourceUsername: start.sourceUsername,
        cursorPosition: start.cursor?.cursor_position,
        oldestTimestampReached: start.cursor?.oldest_timestamp_reached,
        itemsInBatch: 0,
        newlyDiscoveredCount: 0,
        alreadyExistedCount: 0,
        accumulatedCostUsd: start.cursor?.accumulated_cost_usd || 0,
        status: start.status === 'PAUSED' ? 'PAUSED' : 'FAILED',
        error: start.error,
      };
    }

    let poll = await this.pollBackfillRun(sourceId, {
      runId: start.runId,
      fetchFn: options.fetchFn,
    });
    let attempts = 0;
    while (poll.status === 'RUNNING' && attempts < 15) {
      await new Promise((r) => setTimeout(r, 2000));
      poll = await this.pollBackfillRun(sourceId, {
        runId: start.runId,
        fetchFn: options.fetchFn,
      });
      attempts++;
    }

    return {
      success: poll.success && poll.status === 'COMPLETED',
      sourceId,
      sourceUsername: poll.sourceUsername,
      cursorPosition: poll.cursor?.cursor_position,
      oldestTimestampReached: poll.oldestTimestampReached ?? poll.cursor?.oldest_timestamp_reached,
      itemsInBatch: poll.itemsInBatch,
      newlyDiscoveredCount: poll.discoveredCount,
      alreadyExistedCount: poll.alreadyExistedCount,
      accumulatedCostUsd: poll.accumulatedCostUsd,
      status: poll.cursorStatus,
      error: poll.error,
    };
  }

  /**
   * Pauses an active historical backfill run without losing cursor position.
   */
  static async pauseBackfill(sourceId: string): Promise<boolean> {
    const cursor = await Repository.getHistoricalBackfillCursor(sourceId);
    if (!cursor) return false;
    const activeEvent = await Repository.getActiveHistoricalBackfillEvent(sourceId);
    if (activeEvent?.event_id) {
      await Repository.updateApifyWebhookStatus(activeEvent.event_id, 'IGNORED', 'Paused by operator');
    }
    cursor.status = 'PAUSED';
    cursor.active_run_id = null;
    cursor.started_at = null;
    cursor.updated_at = new Date().toISOString();
    return Repository.saveHistoricalBackfillCursor(cursor);
  }

  /**
   * Resumes a paused historical backfill run from its last saved cursor position.
   */
  static async resumeBackfill(sourceId: string): Promise<boolean> {
    const cursor = await Repository.getHistoricalBackfillCursor(sourceId);
    if (!cursor) return false;
    cursor.status = 'IDLE';
    cursor.last_error = null;
    cursor.active_run_id = null;
    cursor.started_at = null;
    cursor.updated_at = new Date().toISOString();
    return Repository.saveHistoricalBackfillCursor(cursor);
  }

  /**
   * Resets the historical backfill cursor (starts over).
   */
  static async resetBackfill(sourceId: string): Promise<boolean> {
    const activeEvent = await Repository.getActiveHistoricalBackfillEvent(sourceId);
    if (activeEvent?.event_id) {
      await Repository.updateApifyWebhookStatus(activeEvent.event_id, 'IGNORED', 'Cursor reset by operator');
    }
    const nowIso = new Date().toISOString();
    const cursor: HistoricalBackfillCursor = {
      source_id: sourceId,
      cursor_position: null,
      last_scraped_timestamp: null,
      oldest_timestamp_reached: null,
      status: 'IDLE',
      batch_size: 100,
      total_discovered_count: 0,
      total_archived_count: 0,
      current_batch_count: 0,
      max_cost_limit_usd: 5.0,
      accumulated_cost_usd: 0.0,
      last_error: null,
      last_run_at: null,
      active_run_id: null,
      started_at: null,
      created_at: nowIso,
      updated_at: nowIso,
    };
    return Repository.saveHistoricalBackfillCursor(cursor);
  }
}
