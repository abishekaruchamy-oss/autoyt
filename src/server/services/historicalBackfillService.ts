/**
 * historicalBackfillService.ts
 * AutoShorts HISTORICAL_BACKFILL Workflow Orchestrator
 *
 * Capabilities:
 * 1. Persistent cursor tracking in Cloudflare D1 (survives restarts/deployments).
 * 2. Resumable historical pagination (timestamp-based & cursor progression).
 * 3. Master database deduplication against NEW_REEL_MONITOR.
 * 4. Strict budget protection ($5.00 default cap, stops before exceeding).
 * 5. Pause, resume, and real-time progress telemetry.
 */

import { randomUUID } from 'node:crypto';
import { Repository } from '../db/repository';
import { ApifyService, ApifyDatasetItem } from './apifyService';
import { decryptToken } from '@/lib/crypto';
import { NewReelMonitorService } from './newReelMonitorService';
import { HistoricalBackfillCursor, MasterReel, InstagramSource, ApifyAccount } from '@/types';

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
   * Starts or resumes a historical backfill batch.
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
    const source = await Repository.getInstagramSource(sourceId);
    if (!source) {
      return {
        success: false,
        sourceId,
        sourceUsername: 'unknown',
        itemsInBatch: 0,
        newlyDiscoveredCount: 0,
        alreadyExistedCount: 0,
        accumulatedCostUsd: 0,
        status: 'FAILED',
        error: 'Instagram source not found.',
      };
    }

    const cursor = await this.getOrCreateCursor(sourceId, options.batchSize || 100);

    // Check if paused or completed
    if (cursor.status === 'PAUSED') {
      return {
        success: false,
        sourceId,
        sourceUsername: source.username,
        cursorPosition: cursor.cursor_position,
        oldestTimestampReached: cursor.oldest_timestamp_reached,
        itemsInBatch: 0,
        newlyDiscoveredCount: 0,
        alreadyExistedCount: 0,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        status: 'PAUSED',
        error: 'Backfill is currently paused. Resume it to continue.',
      };
    }

    // Check budget limit (hard capped at $5.00/month ceiling)
    const costLimit = Math.min(
      options.maxCostLimitUsd ?? 5.0,
      cursor.max_cost_limit_usd || 5.0,
      5.0
    );
    if (cursor.accumulated_cost_usd >= costLimit) {
      cursor.status = 'PAUSED';
      cursor.last_error = `Budget limit ($${costLimit.toFixed(2)}) reached. Backfill paused to prevent charges.`;
      cursor.updated_at = new Date().toISOString();
      await Repository.saveHistoricalBackfillCursor(cursor);
      return {
        success: false,
        sourceId,
        sourceUsername: source.username,
        itemsInBatch: 0,
        newlyDiscoveredCount: 0,
        alreadyExistedCount: 0,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        status: 'PAUSED',
        error: cursor.last_error,
      };
    }

    // Resolve assigned Apify account
    let apifyAccount: ApifyAccount | null = null;
    if (source.assigned_apify_account_id) {
      apifyAccount = await Repository.getApifyAccount(source.assigned_apify_account_id);
    }
    if (!apifyAccount) {
      apifyAccount = await Repository.getDefaultApifyAccount();
    }
    if (!apifyAccount) {
      return {
        success: false,
        sourceId,
        sourceUsername: source.username,
        itemsInBatch: 0,
        newlyDiscoveredCount: 0,
        alreadyExistedCount: 0,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        status: 'FAILED',
        error: 'No active Apify account configured for historical backfill.',
      };
    }

    const effectiveAccountBudget = Math.min(apifyAccount.monthly_budget_usd || 5.0, 5.0);
    if (apifyAccount.current_month_usage_usd >= effectiveAccountBudget) {
      cursor.status = 'PAUSED';
      cursor.last_error = `Monthly Apify account budget reached ($${apifyAccount.current_month_usage_usd.toFixed(2)} / $${effectiveAccountBudget.toFixed(2)}). Backfill paused to prevent charges.`;
      cursor.updated_at = new Date().toISOString();
      await Repository.saveHistoricalBackfillCursor(cursor);
      return {
        success: false,
        sourceId,
        sourceUsername: source.username,
        itemsInBatch: 0,
        newlyDiscoveredCount: 0,
        alreadyExistedCount: 0,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        status: 'PAUSED',
        error: cursor.last_error,
      };
    }

    // Prepare scraper input with historical cursor
    const plainToken = decryptToken(apifyAccount.encrypted_api_token);
    const actorId = source.scraper_actor_id || 'apify/instagram-scraper';
    const batchSize = options.batchSize || cursor.batch_size || 100;

    const scraperInput: any = {
      directUrls: [source.profile_url],
      resultsType: 'reels',
      resultsLimit: batchSize,
    };

    // If we have an existing oldest timestamp reached, paginate backwards
    const effectiveUntilDate = options.untilDate || cursor.oldest_timestamp_reached;
    if (effectiveUntilDate) {
      scraperInput.untilDate = effectiveUntilDate;
    }

    try {
      cursor.status = 'RUNNING';
      cursor.updated_at = new Date().toISOString();
      await Repository.saveHistoricalBackfillCursor(cursor);

      // Execute actor run
      const run = await ApifyService.startActorRun(plainToken, actorId, scraperInput, {
        fetchFn: options.fetchFn,
      });

      // Poll until finished (or return async in production)
      let runStatus = await ApifyService.getRunStatus(plainToken, run.runId, options.fetchFn);
      let attempts = 0;
      while (runStatus.status === 'RUNNING' && attempts < 15) {
        await new Promise((r) => setTimeout(r, 2000));
        runStatus = await ApifyService.getRunStatus(plainToken, run.runId, options.fetchFn);
        attempts++;
      }

      // Retrieve dataset items
      const items = await ApifyService.getDatasetItems(plainToken, run.defaultDatasetId, {
        limit: batchSize,
        fetchFn: options.fetchFn,
      });

      const batchCost = 0.003 * items.length; // ~$0.003 per item
      const newAccumulatedCost = cursor.accumulated_cost_usd + batchCost;

      // Ingest items using shared Master database
      const discovery = await NewReelMonitorService.processDatasetItems(items, {
        source,
        apifyAccountId: apifyAccount.id,
        runId: run.runId,
        datasetId: run.defaultDatasetId,
        workflow: 'HISTORICAL_BACKFILL',
      });

      // Determine oldest timestamp in this batch
      let oldestInBatch: string | null = null;
      for (const item of items) {
        if (item.timestamp) {
          if (!oldestInBatch || item.timestamp < oldestInBatch) {
            oldestInBatch = item.timestamp;
          }
        }
      }

      // Check completion: If fewer items returned than requested or 0 new items, historical exhaustion reached
      const isExhausted = items.length === 0 || (items.length < batchSize && discovery.newlyDiscoveredCount === 0);

      const nowIso = new Date().toISOString();
      cursor.status = isExhausted ? 'COMPLETED' : 'IDLE';
      cursor.cursor_position = oldestInBatch || cursor.cursor_position;
      cursor.oldest_timestamp_reached = oldestInBatch || cursor.oldest_timestamp_reached;
      cursor.last_scraped_timestamp = nowIso;
      cursor.last_run_at = nowIso;
      cursor.total_discovered_count += discovery.newlyDiscoveredCount;
      cursor.current_batch_count += 1;
      cursor.accumulated_cost_usd = newAccumulatedCost;
      cursor.updated_at = nowIso;

      await Repository.saveHistoricalBackfillCursor(cursor);

      // Record Apify usage record
      await Repository.recordApifyUsage({
        id: `usage_${randomUUID()}`,
        apify_account_id: apifyAccount.id,
        run_id: run.runId,
        actor_id: actorId,
        workflow_type: 'HISTORICAL_BACKFILL',
        charge_usd: batchCost,
        dataset_items_count: items.length,
        recorded_at: nowIso,
      });

      return {
        success: true,
        sourceId,
        sourceUsername: source.username,
        cursorPosition: cursor.cursor_position,
        oldestTimestampReached: cursor.oldest_timestamp_reached,
        itemsInBatch: items.length,
        newlyDiscoveredCount: discovery.newlyDiscoveredCount,
        alreadyExistedCount: discovery.alreadyExistedCount,
        accumulatedCostUsd: newAccumulatedCost,
        status: cursor.status,
      };
    } catch (err: any) {
      cursor.status = 'FAILED';
      cursor.last_error = err.message;
      cursor.updated_at = new Date().toISOString();
      await Repository.saveHistoricalBackfillCursor(cursor);

      return {
        success: false,
        sourceId,
        sourceUsername: source.username,
        cursorPosition: cursor.cursor_position,
        oldestTimestampReached: cursor.oldest_timestamp_reached,
        itemsInBatch: 0,
        newlyDiscoveredCount: 0,
        alreadyExistedCount: 0,
        accumulatedCostUsd: cursor.accumulated_cost_usd,
        status: 'FAILED',
        error: err.message,
      };
    }
  }

  /**
   * Pauses an active historical backfill run without losing cursor position.
   */
  static async pauseBackfill(sourceId: string): Promise<boolean> {
    const cursor = await Repository.getHistoricalBackfillCursor(sourceId);
    if (!cursor) return false;
    cursor.status = 'PAUSED';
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
    cursor.updated_at = new Date().toISOString();
    return Repository.saveHistoricalBackfillCursor(cursor);
  }

  /**
   * Resets the historical backfill cursor (starts over).
   */
  static async resetBackfill(sourceId: string): Promise<boolean> {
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
      created_at: nowIso,
      updated_at: nowIso,
    };
    return Repository.saveHistoricalBackfillCursor(cursor);
  }
}
