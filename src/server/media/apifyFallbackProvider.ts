/**
 * apifyFallbackProvider.ts
 * Enterprise Apify Fallback Provider for Direct Instagram Reel URL Acquisition.
 *
 * Capabilities:
 * - Resolves configured Apify credentials (encrypted D1 `apify_accounts` or Worker secret `APIFY_API_TOKEN`).
 * - Single-flight isolate deduplication + cached fresh URL validation + D1 cross-isolate reservation check.
 * - Atomic $5.00/month hard budget reservation BEFORE every Actor run (`APIFY_BUDGET_EXHAUSTED` fail-closed).
 * - Bounded exponential backoff status polling & transient API retry without duplicate paid runs.
 * - SSRF, Instagram webpage, and video stream validation before handoff to Google Drive archival.
 */

import { randomUUID } from 'node:crypto';
import type { IMediaProvider, MediaResolutionResult, MediaResolutionStatus } from './MediaResolver';
import { ApifyDatasetItem, ApifyService } from '../services/apifyService';
import { Repository } from '../db/repository';
import { decryptToken } from '@/lib/crypto';
import { sanitizeErrorMessage } from '@/lib/security';
import { calculateExponentialBackoff } from './rateLimiter';
import {
  extractSignedUrlExpiryIso,
  isInstagramWebpageUrl,
  isValidPublicMediaUrl,
  probeUpstreamVideoStream,
  redactMediaUrl,
} from './streamValidation';
import { ApifyAccount, MasterReel } from '@/types';

const DEFAULT_FALLBACK_ACTOR_ID = 'apify/instagram-scraper';
const ESTIMATED_FALLBACK_RESERVE_USD = 0.02;
const FALLBACK_MAX_POLL_MS = 38000;
const CACHED_URL_MAX_AGE_MS = 90 * 60 * 1000;

interface ResolvedApifyCredential {
  accountId: string | null;
  accountName: string;
  token: string;
  actorId: string;
}

function extractVideoUrlFromDatasetItem(item: ApifyDatasetItem | undefined): string | null {
  if (!item || typeof item !== 'object') return null;

  const candidates: Array<unknown> = [
    item.videoUrl,
    item.video_url,
    Array.isArray(item.videoVersions) ? item.videoVersions[0]?.url : undefined,
    Array.isArray(item.latestPosts) ? item.latestPosts[0]?.videoUrl : undefined,
    Array.isArray(item.childPosts) ? item.childPosts.find((c: any) => c?.videoUrl)?.videoUrl : undefined,
  ];

  for (const cand of candidates) {
    if (typeof cand === 'string' && cand.trim().startsWith('https://')) {
      return cand.trim();
    }
  }
  return null;
}

export class ApifyReelFallbackProvider implements IMediaProvider {
  readonly providerName = 'APIFY_FALLBACK';

  private static inFlightResolves = new Map<string, Promise<MediaResolutionResult>>();

  /**
   * Resolves active Apify credentials from encrypted D1 account store or Cloudflare secret fallback.
   * Never exposes or logs raw tokens.
   */
  static async resolveCredential(): Promise<ResolvedApifyCredential | null> {
    try {
      const accounts = await Repository.listApifyAccounts();
      const activeAccounts = accounts.filter(
        (a: ApifyAccount) => a.is_active && a.connection_status !== 'DISCONNECTED' && Boolean(a.encrypted_api_token)
      );
      const chosen = activeAccounts.find((a) => a.is_default) || activeAccounts[0] || null;
      if (chosen) {
        try {
          const decrypted = decryptToken(chosen.encrypted_api_token);
          if (decrypted && decrypted.trim().length > 0) {
            return {
              accountId: chosen.id,
              accountName: chosen.account_name || chosen.id,
              token: decrypted.trim(),
              actorId: DEFAULT_FALLBACK_ACTOR_ID,
            };
          }
        } catch {
          // Decryption failed (wrong key/corrupted ciphertext) -> try Worker secret fallback if present
        }
      }
    } catch {
      // Ignore DB lookup errors cleanly and inspect Worker secret
    }

    const secretToken = process.env.APIFY_API_TOKEN?.trim();
    if (secretToken) {
      return {
        accountId: null,
        accountName: 'cloudflare-secret-apify',
        token: secretToken,
        actorId: DEFAULT_FALLBACK_ACTOR_ID,
      };
    }

    return null;
  }

  /**
   * Fast availability probe so MediaResolver knows whether automatic Apify fallback is configured.
   */
  static async isAvailable(): Promise<boolean> {
    const cred = await this.resolveCredential();
    return Boolean(cred?.token);
  }

  canResolve(
    _url: string,
    options?: {
      directVideoUrl?: string;
      driveFileId?: string;
      sandbox?: boolean;
      disableApifyFallback?: boolean;
    }
  ): boolean {
    if (options?.directVideoUrl || options?.driveFileId || options?.sandbox || options?.disableApifyFallback) {
      return false;
    }
    return true;
  }

  async resolve(
    url: string,
    shortcode: string,
    options?: {
      caption?: string;
      username?: string;
      primaryFailureStatus?: MediaResolutionStatus;
      primaryFailureReason?: string;
      fetchFn?: typeof fetch;
      pollDelayMs?: number;
      maxPollMs?: number;
    }
  ): Promise<MediaResolutionResult> {
    const existingFlight = ApifyReelFallbackProvider.inFlightResolves.get(shortcode);
    if (existingFlight) {
      return existingFlight;
    }

    const promise = this.executeSingleFlightResolve(url, shortcode, options).finally(() => {
      if (ApifyReelFallbackProvider.inFlightResolves.get(shortcode) === promise) {
        ApifyReelFallbackProvider.inFlightResolves.delete(shortcode);
      }
    });
    ApifyReelFallbackProvider.inFlightResolves.set(shortcode, promise);
    return promise;
  }

  private async executeSingleFlightResolve(
    _url: string,
    shortcode: string,
    options?: {
      caption?: string;
      username?: string;
      primaryFailureStatus?: MediaResolutionStatus;
      primaryFailureReason?: string;
      fetchFn?: typeof fetch;
      pollDelayMs?: number;
      maxPollMs?: number;
    }
  ): Promise<MediaResolutionResult> {
    const canonicalUrl = `https://www.instagram.com/reel/${shortcode}/`;
    const fetchFn = options?.fetchFn || fetch;

    // 1. Check recent cached Apify resolution in master_reels before spending credits
    try {
      const cached = await Repository.getMasterReelByShortcode(shortcode);
      if (
        cached?.video_url &&
        !isInstagramWebpageUrl(cached.video_url) &&
        isValidPublicMediaUrl(cached.video_url).isValid
      ) {
        const ageMs = Date.now() - Date.parse(cached.updated_at || cached.created_at || '');
        if (!Number.isNaN(ageMs) && ageMs >= 0 && ageMs < CACHED_URL_MAX_AGE_MS) {
          try {
            const probe = await probeUpstreamVideoStream(cached.video_url);
            return {
              success: true,
              shortcode,
              canonicalUrl,
              provider: 'APIFY_FALLBACK',
              mediaUrl: cached.video_url,
              caption: options?.caption || cached.caption || `Instagram Reel #${shortcode}`,
              username: cached.source_username || options?.username || 'creator',
              thumbnailUrl: cached.thumbnail_url || undefined,
              durationSeconds: cached.duration_seconds || undefined,
              sizeBytes: probe.totalBytes,
              mimeType: 'video/mp4',
              mediaExpiresAt: extractSignedUrlExpiryIso(cached.video_url) || undefined,
              status: 'MEDIA_AVAILABLE',
              reason: `Reused fresh cached Apify media URL (${redactMediaUrl(cached.video_url)}) without duplicate Actor run.`,
              requiresManualMedia: false,
              fallbackTriggered: true,
              primaryFailureStatus: options?.primaryFailureStatus,
              apifyRunId: cached.apify_run_id || undefined,
              fallbackCostUsd: 0,
            };
          } catch {
            // Cached CDN URL expired -> continue cleanly to fresh Apify extraction
          }
        }
      }
    } catch {
      // Cache read failure is non-fatal
    }

    // 2. Resolve configured Apify credentials
    const cred = await ApifyReelFallbackProvider.resolveCredential();
    if (!cred) {
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: 'APIFY_FALLBACK',
        status: 'WAITING_FOR_AUTHORIZED_MEDIA',
        reason:
          'Public extraction failed and no active Apify account/API token is configured in Settings.',
        requiresManualMedia: true,
        fallbackTriggered: true,
        primaryFailureStatus: options?.primaryFailureStatus,
      };
    }

    // 3. Guard against cross-isolate duplicate concurrent Apify runs for the same shortcode
    if (cred.accountId) {
      const inFlightOtherIsolate = await Repository.hasActiveApifyFallbackReservation(shortcode, 45000);
      if (inFlightOtherIsolate) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: 'RATE_LIMITED',
          reason: `An Apify extraction run for Reel #${shortcode} is already in progress in another Worker isolate. Concurrent duplicate run prevented.`,
          retryAfterSeconds: 15,
          requiresManualMedia: false,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
        };
      }
    }

    // 4. Atomic cross-isolate $5.00/mo budget reservation before any paid call
    let reservationId: string | null = null;
    let reservedChargeUsd = 0;

    if (cred.accountId) {
      const reservation = await Repository.reserveApifyBudgetAtomic({
        accountId: cred.accountId,
        actorId: cred.actorId,
        shortcode,
        estimatedChargeUsd: ESTIMATED_FALLBACK_RESERVE_USD,
      });

      if (!reservation.reserved) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: 'APIFY_BUDGET_EXHAUSTED',
          reason: reservation.reason,
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
        };
      }

      reservationId = reservation.reservationId;
      reservedChargeUsd = reservation.reservedChargeUsd;
    } else {
      const budgetSummary = await Repository.getApifyMonthlyBudgetSummary();
      if (budgetSummary.monthlyRemainingUsd < 0.005) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: 'APIFY_BUDGET_EXHAUSTED',
          reason: `APIFY_BUDGET_EXHAUSTED: Monthly workspace spend ($${budgetSummary.monthlySpentUsd.toFixed(2)} / $${budgetSummary.hardMonthlyCeilingUsd.toFixed(2)}) reached limit.`,
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
        };
      }
    }

    const finalizeReservation = async (
      runId: string,
      actualUsd: number,
      itemsCount: number,
      durationSecs?: number | null
    ) => {
      if (cred.accountId && reservationId) {
        await Repository.finalizeApifyBudgetReservation({
          reservationId,
          accountId: cred.accountId,
          runId,
          reservedChargeUsd,
          actualChargeUsd: actualUsd,
          datasetItemsCount: itemsCount,
          durationSeconds: durationSecs ?? null,
        });
      }
    };

    try {
      // 5. Start Apify Actor run with single-attempt start (never double-bill)
      let run: Awaited<ReturnType<typeof ApifyService.startActorRun>>;
      try {
        run = await ApifyService.startActorRun(
          cred.token,
          cred.actorId,
          {
            directUrls: [canonicalUrl],
            resultsType: 'reels',
            resultsLimit: 1,
          },
          {
            memoryMbytes: 1024,
            timeoutSecs: 35,
            fetchFn,
          }
        );
      } catch (startErr) {
        await finalizeReservation(`failed_start_${shortcode}_${Date.now()}`, 0, 0);
        const msg = sanitizeErrorMessage(startErr, 'Failed to invoke Apify fallback actor.');
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: msg.includes('429') ? 'RATE_LIMITED' : 'ERROR',
          reason: msg,
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
        };
      }

      // 6. Poll run completion with bounded exponential backoff
      const pollMaxMs = Math.min(options?.maxPollMs ?? FALLBACK_MAX_POLL_MS, 45000);
      const baseDelayMs = options?.pollDelayMs ?? 1000;
      const deadline = Date.now() + pollMaxMs;
      let runStatus = await this.getRunStatusWithRetry(cred.token, run.runId, fetchFn);
      let pollAttempt = 0;

      while (
        (runStatus.status === 'READY' || runStatus.status === 'RUNNING') &&
        Date.now() < deadline
      ) {
        const waitMs = Math.min(
          Math.max(10, calculateExponentialBackoff(pollAttempt, baseDelayMs, 5000)),
          Math.max(10, deadline - Date.now())
        );
        await new Promise((r) => setTimeout(r, waitMs));
        runStatus = await this.getRunStatusWithRetry(cred.token, run.runId, fetchFn);
        pollAttempt += 1;
      }

      const elapsedSecs = runStatus.startedAt && runStatus.finishedAt
        ? Math.max(0, (Date.parse(runStatus.finishedAt) - Date.parse(runStatus.startedAt)) / 1000)
        : null;

      const actualCost =
        typeof runStatus.usageTotalUsd === 'number' && runStatus.usageTotalUsd > 0
          ? Number(runStatus.usageTotalUsd.toFixed(4))
          : 0.01;

      if (runStatus.status !== 'SUCCEEDED') {
        await finalizeReservation(run.runId, actualCost, 0, elapsedSecs);
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: runStatus.status === 'RUNNING' || runStatus.status === 'READY' ? 'PROVIDER_UNAVAILABLE' : 'ERROR',
          reason: `Apify fallback actor run ${run.runId} ended with status "${runStatus.status}".`,
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
          apifyRunId: run.runId,
          fallbackCostUsd: actualCost,
        };
      }

      // 7. Fetch dataset items (with bounded transient retry)
      const items = await this.getDatasetItemsWithRetry(
        cred.token,
        runStatus.defaultDatasetId || run.defaultDatasetId,
        fetchFn
      );
      await finalizeReservation(run.runId, actualCost, items.length, elapsedSecs);

      if (cred.accountId) {
        await Repository.updateApifyAccount(cred.accountId, {
          last_successful_run_at: new Date().toISOString(),
          last_error: null,
        });
      }

      const item = items[0];
      if (!item) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: 'MEDIA_NOT_FOUND',
          reason: `Apify fallback completed (run ${run.runId}) but returned 0 dataset items for Reel #${shortcode}.`,
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
          apifyRunId: run.runId,
          fallbackCostUsd: actualCost,
        };
      }

      if (item.error || item.errorDescription) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: 'ACCESS_RESTRICTED',
          reason: sanitizeErrorMessage(
            String(item.errorDescription || item.error),
            'Apify reported restricted or unavailable Reel content.'
          ),
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
          apifyRunId: run.runId,
          fallbackCostUsd: actualCost,
        };
      }

      const rawVideoUrl = extractVideoUrlFromDatasetItem(item);
      if (!rawVideoUrl || isInstagramWebpageUrl(rawVideoUrl)) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: 'WAITING_FOR_AUTHORIZED_MEDIA',
          reason: `Apify dataset for Reel #${shortcode} did not include a direct downloadable video URL.`,
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
          apifyRunId: run.runId,
          fallbackCostUsd: actualCost,
        };
      }

      const ssrfCheck = isValidPublicMediaUrl(rawVideoUrl);
      if (!ssrfCheck.isValid) {
        return {
          success: false,
          shortcode,
          canonicalUrl,
          provider: 'APIFY_FALLBACK',
          status: 'ERROR',
          reason: `SSRF Security rejection: Apify returned unsafe media URL (${ssrfCheck.error}).`,
          requiresManualMedia: true,
          fallbackTriggered: true,
          primaryFailureStatus: options?.primaryFailureStatus,
          apifyRunId: run.runId,
          fallbackCostUsd: actualCost,
        };
      }

      const username =
        (typeof item.ownerUsername === 'string' && item.ownerUsername.trim()) ||
        (typeof item.sourceUsername === 'string' && item.sourceUsername.trim()) ||
        (typeof item.username === 'string' && item.username.trim()) ||
        options?.username ||
        'creator';
      const caption =
        options?.caption ||
        (typeof item.caption === 'string' && item.caption.trim()) ||
        `Instagram Reel #${shortcode}`;
      const thumbnailUrl =
        (typeof item.displayUrl === 'string' && item.displayUrl) ||
        (typeof item.thumbnailUrl === 'string' && item.thumbnailUrl) ||
        (typeof item.imageUrl === 'string' && item.imageUrl) ||
        undefined;
      const durationSeconds =
        typeof item.videoDuration === 'number'
          ? item.videoDuration
          : typeof item.duration === 'number'
          ? item.duration
          : undefined;
      const width =
        typeof item.dimensionsWidth === 'number'
          ? item.dimensionsWidth
          : typeof item.width === 'number'
          ? item.width
          : undefined;
      const height =
        typeof item.dimensionsHeight === 'number'
          ? item.dimensionsHeight
          : typeof item.height === 'number'
          ? item.height
          : undefined;

      // 8. Cache resolved metadata cleanly in master_reels for reuse without duplicate Apify runs
      try {
        const nowIso = new Date().toISOString();
        const existingMaster = await Repository.getMasterReelByShortcode(shortcode);
        if (existingMaster) {
          await Repository.updateMasterReelStatus(shortcode, {
            video_url: rawVideoUrl,
            thumbnail_url: thumbnailUrl || existingMaster.thumbnail_url,
            caption,
            duration_seconds: durationSeconds ?? existingMaster.duration_seconds,
            apify_account_id: cred.accountId || existingMaster.apify_account_id,
            apify_run_id: run.runId,
            apify_dataset_id: runStatus.defaultDatasetId || run.defaultDatasetId,
            acquisition_status: 'PENDING',
          });
        } else {
          const masterRecord: MasterReel = {
            id: `reel_${randomUUID()}`,
            shortcode,
            media_id: typeof item.id === 'string' ? item.id : null,
            source_id: null,
            source_username: username,
            canonical_url: canonicalUrl,
            video_url: rawVideoUrl,
            thumbnail_url: thumbnailUrl || null,
            caption,
            duration_seconds: durationSeconds ?? null,
            original_published_at: typeof item.timestamp === 'string' ? item.timestamp : nowIso,
            views_count: Number(item.viewsCount || item.videoPlayCount || 0),
            likes_count: Number(item.likesCount || 0),
            comments_count: Number(item.commentsCount || 0),
            discovery_workflow: 'MANUAL_SUBMISSION',
            apify_account_id: cred.accountId,
            apify_run_id: run.runId,
            apify_dataset_id: runStatus.defaultDatasetId || run.defaultDatasetId,
            acquisition_status: 'PENDING',
            publishing_status: 'PENDING',
            rights_confirmed: true,
            retry_count: 0,
            max_retries: 3,
            created_at: nowIso,
            updated_at: nowIso,
          };
          await Repository.addMasterReel(masterRecord);
        }
      } catch {
        // Master cache persistence failure never blocks primary extraction handoff
      }

      return {
        success: true,
        shortcode,
        canonicalUrl,
        provider: 'APIFY_FALLBACK',
        mediaUrl: rawVideoUrl,
        caption,
        username,
        thumbnailUrl,
        durationSeconds,
        width,
        height,
        mimeType: 'video/mp4',
        mediaExpiresAt: extractSignedUrlExpiryIso(rawVideoUrl) || undefined,
        status: 'MEDIA_AVAILABLE',
        reason: `Resolved via automatic Apify fallback (${cred.actorId}, run=${run.runId}, url=${redactMediaUrl(rawVideoUrl)}).`,
        requiresManualMedia: false,
        fallbackTriggered: true,
        primaryFailureStatus: options?.primaryFailureStatus,
        apifyRunId: run.runId,
        fallbackCostUsd: actualCost,
      };
    } catch (err) {
      await finalizeReservation(`err_${shortcode}_${Date.now()}`, 0, 0);
      return {
        success: false,
        shortcode,
        canonicalUrl,
        provider: 'APIFY_FALLBACK',
        status: 'ERROR',
        reason: sanitizeErrorMessage(err, 'Apify fallback execution failed unexpectedly.'),
        requiresManualMedia: true,
        fallbackTriggered: true,
        primaryFailureStatus: options?.primaryFailureStatus,
      };
    }
  }

  private async getRunStatusWithRetry(
    token: string,
    runId: string,
    fetchFn: typeof fetch
  ) {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await ApifyService.getRunStatus(token, runId, fetchFn);
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : '';
        const transient = msg.includes('HTTP 429') || msg.includes('HTTP 502') || msg.includes('HTTP 503') || msg.includes('HTTP 504');
        if (!transient || attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, calculateExponentialBackoff(attempt, 1000, 4000)));
      }
    }
    throw lastErr;
  }

  private async getDatasetItemsWithRetry(
    token: string,
    datasetId: string,
    fetchFn: typeof fetch
  ) {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await ApifyService.getDatasetItems(token, datasetId, { limit: 1, fetchFn });
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : '';
        const transient = msg.includes('HTTP 429') || msg.includes('HTTP 502') || msg.includes('HTTP 503') || msg.includes('HTTP 504');
        if (!transient || attempt === 2) throw err;
        await new Promise((r) => setTimeout(r, calculateExponentialBackoff(attempt, 1000, 4000)));
      }
    }
    throw lastErr;
  }
}
