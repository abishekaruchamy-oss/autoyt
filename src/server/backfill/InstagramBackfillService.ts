import { GoogleDriveService } from '../services/googleDriveService';
import { YouTubeService } from '../services/youtubeService';
import { MediaResolver } from '../media/MediaResolver';
import { signUploadReceipt, createProductionReceipt } from './uploadProvenance';
/**
 * InstagramBackfillService.ts
 *
 * Core Orchestration Engine for Persistent Instagram Profile-to-YouTube Shorts Backfill.
 *
 * Strict Compliance:
 * - Absolute restriction: Zero Meta Graph API, zero Instagram Business Discovery API.
 * - Discovery via verified non-Meta providers: PublicWeb, RemoteReclip, DirectManifest.
 * - Historical backfill snapshot sorted newest to oldest (1..N).
 * - Sequential execution, strictly preserving historical queue order.
 * - MAX_UPLOADS_PER_DAY = 2 enforced persistently alongside global publishing schedule.
 * - Checkpoints advanced ONLY after verified successful YouTube upload.
 * - Failures preserved and never silently skipped.
 * - Newly discovered Reels tracked in separate NEW_ARRIVAL queue without mutating historical positions.
 * - Mandatory content-rights authorization enforcement before download/publishing.
 */

import { BackfillRepository } from './BackfillRepository';
import { VerifiedUploadReceipt } from './uploadProvenance';
import { PublicWebBackfillProvider } from './providers/PublicWebBackfillProvider';
import { RemoteReclipBackfillProvider } from './providers/RemoteReclipBackfillProvider';
import { DirectManifestBackfillProvider } from './providers/DirectManifestBackfillProvider';
import { FlexibleIngestionCoordinator } from './FlexibleIngestionCoordinator';
import { BackfillDiscoveryOptions } from './providers/types';
import { IBackfillDiscoveryProvider, BackfillDiscoveryResult } from './providers/types';
import {
  BackfillProfile,
  BackfillReel,
  BackfillDashboardSummary,
  BackfillProfileSubmissionPayload,
  DiscoveredReelCandidate,
} from '@/types/backfill';
import { Repository } from '../db/repository';
import { GlobalPublishingGateService } from '../services/globalPublishingGateService';
import { GlobalDuplicatePreventionService } from '../services/globalDuplicatePreventionService';
import { DriveShortsSchedulerService } from '../queue/DriveShortsSchedulerService';
import { TopicMetadataService } from '../metadata/TopicMetadataService';
import { resolveGeminiApiKey } from '../services/aiMetadataCoordinator';

export interface UploadResult {
  success: boolean;
  videoId?: string;
  videoUrl?: string;
  driveFileId?: string;
  driveFileUrl?: string;
  error?: string;
  uncertain?: boolean;
  receipt?: VerifiedUploadReceipt;
}

export type BackfillUploadAdapter = (reel: BackfillReel) => Promise<UploadResult>;


/**
 * Validates whether a video ID is a genuine YouTube Data API v3 ID.
 * Standard YouTube video IDs are strictly 11 base64url characters (alphanumeric, -, _).
 * Synthetic/mock IDs (e.g. yt_backfill_*, yt_p11_*, mock_*, test_*) are rejected.
 */
export function isGenuineYouTubeVideoId(id?: string | null): boolean {
  if (!id || typeof id !== 'string') return false;
  const genuineYtRegex = /^[a-zA-Z0-9_-]{11}$/;
  if (!genuineYtRegex.test(id)) return false;
  // Reject synthetic/mock patterns
  if (
    id.startsWith('yt_') ||
    id.startsWith('mock_') ||
    id.startsWith('test_') ||
    id.startsWith('sim_') ||
    id.includes('flower') ||
    id.includes('priv')
  ) {
    return false;
  }
  return true;
}

/**
 * Forces and verifies that all YouTube Shorts uploads via Backfill Engine
 * strictly enforce privacyStatus: 'private'. Rejects public or unlisted input.
 */
export function enforceServerSidePrivateVisibility(privacyStatus?: string): 'private' {
  if (privacyStatus && privacyStatus !== 'private') {
    throw new Error(
      `[SECURITY_VIOLATION] Prohibited privacyStatus '${privacyStatus}'. AutoShorts backfill engine strictly mandates privacyStatus: 'private'. Public or unlisted publishing is prohibited.`
    );
  }
  return 'private';
}

export interface ReconciliationCandidateVideo {
  channelId: string;
  videoId: string;
  title: string;
  description?: string;
  privacyStatus: string;
  publishedAt: number;
}

/**
 * Validates whether a video discovered on YouTube matches the exact Reel and attempt,
 * preventing unrelated videos on the channel from being treated as successful uploads.
 */
export function validateReconciliationMatch(params: {
  candidate: ReconciliationCandidateVideo;
  targetChannelId: string;
  expectedShortcode: string;
  attemptTimestamp: number;
  maxWindowMs?: number;
}): { valid: boolean; reason?: string } {
  if (params.candidate.channelId !== params.targetChannelId) {
    return {
      valid: false,
      reason: `Channel mismatch: Video belongs to channel ${params.candidate.channelId}, expected ${params.targetChannelId}`,
    };
  }

  if (params.candidate.privacyStatus !== 'private') {
    return {
      valid: false,
      reason: `Privacy mismatch: Video has privacyStatus '${params.candidate.privacyStatus}', strictly expected 'private'`,
    };
  }

  const matchesShortcode =
    params.candidate.title.includes(params.expectedShortcode) ||
    Boolean(params.candidate.description && params.candidate.description.includes(params.expectedShortcode));

  if (!matchesShortcode) {
    return {
      valid: false,
      reason: `Metadata mismatch: Video title and description do not contain expected reel identifier '${params.expectedShortcode}'`,
    };
  }

  const windowMs = params.maxWindowMs ?? 15 * 60 * 1000; // 15 minute reconciliation window
  const timeDiff = Math.abs(params.candidate.publishedAt - params.attemptTimestamp);
  if (timeDiff > windowMs) {
    return {
      valid: false,
      reason: `Timestamp mismatch: Video published at ${new Date(params.candidate.publishedAt).toISOString()}, outside attempt window (${Math.round(timeDiff / 1000)}s > ${windowMs / 1000}s)`,
    };
  }

  return { valid: true };
}

export class InstagramBackfillService {
  public static readonly MAX_UPLOADS_PER_DAY = 2;

  private static webProvider = new PublicWebBackfillProvider();
  private static remoteProvider = new RemoteReclipBackfillProvider();
  private static manifestProvider = new DirectManifestBackfillProvider();

  /**
   * Validates Instagram Profile URL and extracts normalized username.
   */
  static validateProfileUrl(rawUrl: string): {
    isValid: boolean;
    username?: string;
    canonicalUrl?: string;
    error?: string;
  } {
    if (!rawUrl || typeof rawUrl !== 'string') {
      return { isValid: false, error: 'Profile URL is required.' };
    }

    const trimmed = rawUrl.trim();
    const match = trimmed.match(
      /(?:https?:\/\/)?(?:www\.)?instagram\.com\/([A-Za-z0-9._]{1,30})\/?(?:reels\/?)?/i
    );

    if (!match || !match[1]) {
      return {
        isValid: false,
        error: 'Invalid Instagram profile URL. Must be in the format: https://www.instagram.com/{username}/',
      };
    }

    const username = match[1].toLowerCase();
    // Exclude reserved Instagram system routes
    const reserved = ['reels', 'p', 'tv', 'explore', 'stories', 'accounts', 'direct', 'api'];
    if (reserved.includes(username)) {
      return {
        isValid: false,
        error: `Invalid profile username: "${username}" is an Instagram system route.`,
      };
    }

    return {
      isValid: true,
      username,
      canonicalUrl: `https://www.instagram.com/${username}/`,
    };
  }

  /**
   * Submits a profile for persistent backfill:
   * 1. URL validation.
   * 2. Content rights authorization check.
   * 3. Profile persistence in D1.
   * 4. Automatic historical discovery traversal via non-Meta providers.
   * 5. Historical inventory snapshot creation (newest to oldest).
   */
  static async submitProfile(
    payload: BackfillProfileSubmissionPayload,
    options?: {
      customHtml?: string;
      customCandidates?: DiscoveredReelCandidate[];
      manifestJson?: string;
    }
  ): Promise<{
    success: boolean;
    profile?: BackfillProfile;
    discoveryResult?: BackfillDiscoveryResult;
    inventoryCount?: number;
    error?: string;
  }> {
    // 1. Validate profile URL
    const validation = this.validateProfileUrl(payload.profileUrl);
    if (!validation.isValid || !validation.username || !validation.canonicalUrl) {
      return { success: false, error: validation.error };
    }

    // 2. Mandatory Explicit Content Rights Check (standing declaration alone never suffices)
    const isAuthorized = Boolean(payload.confirmedRights);
    const authStatus = isAuthorized ? 'AUTHORIZED' : 'BLOCKED';

    if (!isAuthorized) {
      return {
        success: false,
        error:
          'Authorization required: You must explicitly confirm rights for this profile content before ingesting (standing declaration alone does not bypass per-source rights checks).',
      };
    }

    // 3. Save or update profile in isolated backfill database
    const profile = await BackfillRepository.saveProfile({
      profileUrl: validation.canonicalUrl,
      username: validation.username,
      authorizationStatus: authStatus,
      authorizationText:
        payload.authorizationText ||
        'Operator declared ownership or express reuse distribution license.',
      authorizedBy: payload.operatorIdentity || 'system-admin',
      discoveryStatus: 'IN_PROGRESS',
    });

    // 4. Run historical discovery with merged payload manifest/candidate options and flexible sources
    const mergedOptions: BackfillDiscoveryOptions = {
      customHtml: options?.customHtml,
      candidates: options?.customCandidates || payload.candidates,
      manifestJson: options?.manifestJson || payload.manifestJson,
      manifestUrl: payload.manifestUrl,
      directVideoUrl: payload.directVideoUrl,
      driveFolderId: payload.driveFolderId,
      driveFileIds: payload.driveFileIds,
      exportJson: payload.exportJson,
      exportUrl: payload.exportUrl,
      sourceSelectionStrategy: payload.sourceSelectionStrategy,
    };
    const discovery = await this.discoverProfileReels(profile.profile_url, profile.username, mergedOptions);

    // Record provider health
    await BackfillRepository.updateProviderHealth(
      discovery.provider,
      discovery.success,
      discovery.error
    );

    if (!discovery.success) {
      await BackfillRepository.updateProfile(profile.id, {
        discovery_status: discovery.status,
        last_error: discovery.error,
        selected_source: discovery.selectedSource,
        source_diagnostics: discovery.sourceEvaluations ? JSON.stringify(discovery.sourceEvaluations) : undefined,
      });

      return {
        success: false,
        profile: (await BackfillRepository.getProfileById(profile.id))!,
        discoveryResult: discovery,
        error: discovery.error,
      };
    }

    // 5. Build stable historical inventory (newest to oldest)
    const saveRes = await BackfillRepository.saveDiscoveredReels(
      profile.id,
      discovery.reels,
      discovery.provider,
      true // isInitialHistorical
    );

    // Update profile metadata and selected source
    await BackfillRepository.updateProfile(profile.id, {
      display_name: discovery.profileInfo?.displayName,
      avatar_url: discovery.profileInfo?.avatarUrl,
      discovery_status: 'DISCOVERED',
      discovery_provider: discovery.provider,
      selected_source: discovery.selectedSource,
      source_diagnostics: discovery.sourceEvaluations ? JSON.stringify(discovery.sourceEvaluations) : undefined,
    });

    const updatedProfile = await BackfillRepository.getProfileById(profile.id);

    return {
      success: true,
      profile: updatedProfile!,
      discoveryResult: discovery,
      inventoryCount: saveRes.inserted,
    };
  }

  /**
   * Evaluates available non-Meta discovery providers in prioritized order via FlexibleIngestionCoordinator:
   * Source A (Creator Original Media) -> Source B (Google Drive) -> Source C (Instagram Export) ->
   * Source D (Direct Manifest) -> Source E (Public Web & Remote Resolver).
   */
  static async discoverProfileReels(
    profileUrl: string,
    username: string,
    options?: BackfillDiscoveryOptions & {
      customCandidates?: DiscoveredReelCandidate[];
    }
  ): Promise<BackfillDiscoveryResult> {
    const coordinatorOptions: BackfillDiscoveryOptions = {
      ...options,
      candidates: options?.candidates || options?.customCandidates,
    };
    return FlexibleIngestionCoordinator.discoverProfileReels(profileUrl, username, coordinatorOptions);
  }

  /**
   * Attaches an owner-authorized manifest to an existing profile (e.g. after initial public discovery was LOGIN_GATED).
   */
  static async attachManifest(
    profileId: string,
    params: {
      manifestJson?: string;
      manifestUrl?: string;
      candidates?: DiscoveredReelCandidate[];
    }
  ): Promise<{
    success: boolean;
    profile?: BackfillProfile;
    discoveryResult?: BackfillDiscoveryResult;
    inventoryCount?: number;
    error?: string;
  }> {
    const profile = await BackfillRepository.getProfileById(profileId);
    if (!profile) {
      return { success: false, error: `Profile ${profileId} not found.` };
    }

    const discovery = await FlexibleIngestionCoordinator.discoverProfileReels(profile.profile_url, profile.username, {
      candidates: params.candidates,
      manifestJson: params.manifestJson,
      manifestUrl: params.manifestUrl,
      sourceSelectionStrategy: 'CREATOR_MANIFEST',
    });

    if (!discovery.success) {
      await BackfillRepository.updateProfile(profile.id, {
        discovery_status: discovery.status,
        last_error: discovery.error,
      });
      return {
        success: false,
        profile: (await BackfillRepository.getProfileById(profile.id))!,
        discoveryResult: discovery,
        error: discovery.error,
      };
    }

    // Save discovered reels
    const saveRes = await BackfillRepository.saveDiscoveredReels(
      profile.id,
      discovery.reels,
      discovery.provider,
      true
    );

    await BackfillRepository.updateProfile(profile.id, {
      discovery_status: 'DISCOVERED',
      discovery_provider: discovery.provider,
      selected_source: discovery.selectedSource || 'CREATOR_MANIFEST',
      source_diagnostics: discovery.sourceEvaluations ? JSON.stringify(discovery.sourceEvaluations) : undefined,
      last_error: null,
    });

    const updatedProfile = await BackfillRepository.getProfileById(profile.id);

    return {
      success: true,
      profile: updatedProfile!,
      discoveryResult: discovery,
      inventoryCount: saveRes.inserted,
    };
  }

  /**
   * Executes a daily processing run for the profile:
   * - Strictly adheres to global publishing schedule (default 2/day, 12:00 & 18:30 Asia/Kolkata, 6h interval, 14/week).
   * - Processes sequentially in historical order.
   * - Advances checkpoint ONLY after confirmed YouTube upload.
   * - Never skips failed reels silently.
   */
  static async runDailyBatch(
    profileId: string,
    options?: {
      dateStr?: string;
      nowMs?: number;
      maxItems?: number;
      uploadAdapter?: BackfillUploadAdapter;
      allowRetryFailed?: boolean;
    }
  ): Promise<{
    success: boolean;
    processedCount: number;
    failedCount: number;
    pausedQuota: boolean;
    lastPosition: number;
    reason?: string;
    results: Array<{
      reelId: string;
      shortcode: string;
      historicalPosition: number | null;
      outcome: 'SUCCESS' | 'FAILED' | 'UNCERTAIN_RECONCILED';
      videoId?: string;
      error?: string;
    }>;
  }> {
    const profile = await BackfillRepository.getProfileById(profileId);
    if (!profile) {
      return {
        success: false,
        processedCount: 0,
        failedCount: 0,
        pausedQuota: false,
        lastPosition: 0,
        reason: 'Profile not found.',
        results: [],
      };
    }

    if (!options?.uploadAdapter && (process.env.NODE_ENV === 'production' || process.env.AUTOSHORTS_PRODUCTION_MODE === 'true')) {
      throw new Error('[PRODUCTION_GUARD] An explicit verified production upload adapter must be provided in production mode.');
    }

    const nowMs = options?.nowMs ?? Date.now();
    const { dailyLimit: effectiveGlobalDailyLimit, schedule } =
      await GlobalPublishingGateService.getEffectiveDailyLimit();
    const dateStr =
      options?.dateStr ||
      DriveShortsSchedulerService.getTimeContext(nowMs, schedule.timezone || 'Asia/Kolkata').istDate;
    const maxItems = Math.max(
      1,
      Math.min(options?.maxItems ?? effectiveGlobalDailyLimit, effectiveGlobalDailyLimit, this.MAX_UPLOADS_PER_DAY)
    );
    const results: Array<{
      reelId: string;
      shortcode: string;
      historicalPosition: number | null;
      outcome: 'SUCCESS' | 'FAILED' | 'UNCERTAIN_RECONCILED';
      videoId?: string;
      error?: string;
    }> = [];

    let processedCount = 0;
    let failedCount = 0;
    let pausedQuota = false;
    let stopReason: string | undefined = undefined;

    // Enforce global publishing gatekeeper BEFORE claiming or uploading any Reel
    const initialGate = await GlobalPublishingGateService.evaluatePublishGate({
      nowMs,
      source: 'BACKFILL',
      dateStrOverride: options?.dateStr,
    });
    if (!initialGate.allowed) {
      const isQuotaBlocked =
        initialGate.code === 'DAILY_CAP_REACHED' || initialGate.code === 'WEEKLY_CAP_REACHED';
      return {
        success: initialGate.code !== 'PAUSED',
        processedCount: 0,
        failedCount: 0,
        pausedQuota: isQuotaBlocked,
        lastPosition: (await BackfillRepository.getCheckpoint(profileId))?.last_completed_position || 0,
        reason: initialGate.reason,
        results: [],
      };
    }

    // Check daily quota upfront
    const dailyUsage = await BackfillRepository.getDailyUsage(profileId, dateStr);
    if (dailyUsage.upload_count >= dailyUsage.max_daily_limit) {
      return {
        success: true,
        processedCount: 0,
        failedCount: 0,
        pausedQuota: true,
        lastPosition: (await BackfillRepository.getCheckpoint(profileId))?.last_completed_position || 0,
        reason: `Daily upload quota already reached (${dailyUsage.upload_count}/${dailyUsage.max_daily_limit}) for ${dateStr}.`,
        results: [],
      };
    }

    const availableSlots = Math.min(maxItems, dailyUsage.max_daily_limit - dailyUsage.upload_count);

    for (let i = 0; i < availableSlots; i++) {
      // Reserve an atomic D1 publishing slot BEFORE claiming or uploading the next Reel
      const reserveGate = await GlobalPublishingGateService.evaluateAndReservePublishGate({
        nowMs,
        source: 'BACKFILL',
        dateStrOverride: options?.dateStr,
      });
      if (!reserveGate.allowed) {
        stopReason = reserveGate.reason;
        if (
          reserveGate.code === 'DAILY_CAP_REACHED' ||
          reserveGate.code === 'WEEKLY_CAP_REACHED'
        ) {
          pausedQuota = true;
        }
        break;
      }

      const reservationId = reserveGate.reservationId;
      let reservationSettled = false;

      let claimedReel: BackfillReel | null = null;
      let registryClaimed = false;

      try {
        // 1. Claim next reel in line
        const claim = await BackfillRepository.claimNextReel(profileId, {
          dateStr,
          allowRetryFailed: options?.allowRetryFailed ?? false,
        });

        if (!claim.claimed || !claim.reel) {
          await GlobalPublishingGateService.releasePublishReservation(reservationId);
          reservationSettled = true;
          stopReason = claim.reason || 'No further claimable Reels.';
          if (claim.reason?.includes('Daily upload limit reached')) {
            pausedQuota = true;
          }
          break;
        }

        const reel = claim.reel;
        claimedReel = reel;

        if (reservationId) {
          const { bound } = await GlobalPublishingGateService.bindPublishReservationReelKey(
            reservationId,
            { shortcode: reel.shortcode }
          );
          if (!bound) {
            await BackfillRepository.recordReelFailure({
              reelId: reel.id,
              profileId,
              errorMessage: `Upload blocked by concurrent/ambiguous global slot reservation for ${reel.shortcode}.`,
            });
            reservationSettled = true;
            failedCount++;
            results.push({
              reelId: reel.id,
              shortcode: reel.shortcode,
              historicalPosition: reel.historical_position,
              outcome: 'FAILED',
              error: `Reel ${reel.shortcode} is already reserved or held for reconciliation.`,
            });
            stopReason = `Reel ${reel.shortcode} blocked by global slot reservation lock.`;
            break;
          }
        }

        try {
          const inputTarget = reel.canonical_url || `https://www.instagram.com/reel/${reel.shortcode}/`;
          const norm = GlobalDuplicatePreventionService.normalizeReel(inputTarget);

          if (norm.isValid) {
            const dupClaim = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
              inputUrl: norm.canonicalUrl,
              source: 'HISTORICAL_BACKFILL',
              driveFileId: reel.drive_file_id || undefined,
            });

            if (!dupClaim.claimed) {
              await GlobalPublishingGateService.releasePublishReservation(reservationId);
              reservationSettled = true;
              if (dupClaim.status === 'DUPLICATE_ALREADY_PUBLISHED' && dupClaim.youtubeVideoId) {
                await BackfillRepository.confirmReelUploadSuccess({
                  reelId: reel.id,
                  profileId,
                  youtubeVideoId: dupClaim.youtubeVideoId,
                  youtubeVideoUrl:
                    dupClaim.youtubeVideoUrl || `https://youtube.com/shorts/${dupClaim.youtubeVideoId}`,
                  driveFileId: reel.drive_file_id || undefined,
                  dateStr,
                  processedAtIso: new Date(nowMs).toISOString(),
                });
                stopReason = dupClaim.error || `Reel ${reel.shortcode} already published (${dupClaim.youtubeVideoId}).`;
              } else {
                await BackfillRepository.recordReelFailure({
                  reelId: reel.id,
                  profileId,
                  errorMessage:
                    dupClaim.error || `Cross-pipeline duplicate/reconciliation lock (${dupClaim.status}).`,
                });
                failedCount++;
                results.push({
                  reelId: reel.id,
                  shortcode: reel.shortcode,
                  historicalPosition: reel.historical_position,
                  outcome: 'FAILED',
                  error: dupClaim.error,
                });
                stopReason = dupClaim.error || `Upload blocked by cross-pipeline lock (${dupClaim.status}).`;
              }
              break;
            }
            registryClaimed = true;
          } else {
            // Short synthetic fixture shortcodes (<9 chars) still enforce atomic upload_registry locking
            const directClaim = await Repository.tryClaimUploadRegistry({
              shortcode: reel.shortcode,
              reel_id: `reel_${reel.shortcode}`,
              acquisition_source: 'HISTORICAL_BACKFILL',
              publishing_status: 'PROCESSING',
              drive_file_id: reel.drive_file_id || null,
            });
            if (!directClaim.claimed) {
              await GlobalPublishingGateService.releasePublishReservation(reservationId);
              reservationSettled = true;
              const existing = directClaim.record;
              if (existing.publishing_status === 'PUBLISHED' && existing.youtube_video_id) {
                await BackfillRepository.confirmReelUploadSuccess({
                  reelId: reel.id,
                  profileId,
                  youtubeVideoId: existing.youtube_video_id,
                  youtubeVideoUrl:
                    existing.youtube_video_url || `https://youtube.com/shorts/${existing.youtube_video_id}`,
                  driveFileId: reel.drive_file_id || undefined,
                  dateStr,
                  processedAtIso: new Date(nowMs).toISOString(),
                });
                stopReason = `Reel ${reel.shortcode} already published (${existing.youtube_video_id}).`;
              } else {
                const lockErr = `Upload blocked by cross-pipeline lock (${existing.publishing_status}).`;
                await BackfillRepository.recordReelFailure({
                  reelId: reel.id,
                  profileId,
                  errorMessage: lockErr,
                });
                failedCount++;
                results.push({
                  reelId: reel.id,
                  shortcode: reel.shortcode,
                  historicalPosition: reel.historical_position,
                  outcome: 'FAILED',
                  error: lockErr,
                });
                stopReason = lockErr;
              }
              break;
            }
            registryClaimed = true;
          }
        } catch (claimErr) {
          if (!(claimErr instanceof Error && claimErr.message.includes('no such table'))) {
            throw claimErr;
          }
        }

        // 2. Perform upload via provided adapter or default YouTube pipeline
        let uploadOutcome: UploadResult;

        if (options?.uploadAdapter) {
          uploadOutcome = await options.uploadAdapter(reel);
        } else {
          // Default mock/safe adapter if not in full production context
          if (process.env.NODE_ENV === 'production' || process.env.AUTOSHORTS_PRODUCTION_MODE === 'true') {
            throw new Error('[PRODUCTION_GUARD] An explicit verified production upload adapter must be provided in production mode.');
          }
          uploadOutcome = await this.defaultSafeUploadAdapter(reel);
        }

        // 3. Handle upload outcome
        if (uploadOutcome.uncertain) {
          // Ambiguous upload outcome: reconcile before retrying
          const recon = await BackfillRepository.reconcileUncertainUpload(
            reel.id,
            profileId,
            uploadOutcome.videoId,
            uploadOutcome.receipt
          );

          if (recon.status === 'COMPLETED' && uploadOutcome.videoId) {
            results.push({
              reelId: reel.id,
              shortcode: reel.shortcode,
              historicalPosition: reel.historical_position,
              outcome: 'UNCERTAIN_RECONCILED',
              videoId: uploadOutcome.videoId,
              error: uploadOutcome.error,
            });
            processedCount++;
            if (registryClaimed) {
              try {
                await GlobalDuplicatePreventionService.recordSuccessfulPublication({
                  shortcode: reel.shortcode,
                  youtubeVideoId: uploadOutcome.videoId,
                  youtubeVideoUrl:
                    uploadOutcome.videoUrl || `https://youtube.com/shorts/${uploadOutcome.videoId}`,
                  driveFileId: uploadOutcome.driveFileId || reel.drive_file_id || undefined,
                });
              } catch {}
            }
            try {
              await GlobalPublishingGateService.recordConfirmedGlobalPublish({
                nowMs,
                dateStrOverride: dateStr,
                dailyLimit: effectiveGlobalDailyLimit,
                youtubeVideoId: uploadOutcome.videoId,
                shortcode: reel.shortcode,
                reelId: reel.id,
                driveFileId: uploadOutcome.driveFileId || reel.drive_file_id || undefined,
                reservationId,
              });
            } catch {}
            await GlobalPublishingGateService.confirmPublishReservation(reservationId, {
              youtubeVideoId: uploadOutcome.videoId,
              shortcode: reel.shortcode,
              confirmedAtMs: nowMs,
            });
            reservationSettled = true;
          } else {
            const reconErr = `RECONCILIATION_REQUIRED: ${uploadOutcome.error || 'Uncertain upload status requires verification before retry.'}`;
            await BackfillRepository.recordReelFailure({
              reelId: reel.id,
              profileId,
              errorMessage: reconErr,
            });
            if (registryClaimed) {
              try {
                await GlobalDuplicatePreventionService.markReconciliationRequired(
                  reel.shortcode,
                  reconErr,
                  undefined,
                  reel.drive_file_id || undefined
                );
              } catch {}
            }
            await GlobalPublishingGateService.markPublishReservationAmbiguous(reservationId, {
              reason: reconErr,
              shortcode: reel.shortcode,
              nowMs,
            });
            reservationSettled = true;
            failedCount++;
            results.push({
              reelId: reel.id,
              shortcode: reel.shortcode,
              historicalPosition: reel.historical_position,
              outcome: 'FAILED',
              error: reconErr,
            });
            stopReason = reconErr;
            break;
          }
        } else if (uploadOutcome.success && uploadOutcome.videoId) {
          // Confirmed YouTube Shorts upload
          await BackfillRepository.confirmReelUploadSuccess({
            reelId: reel.id,
            profileId,
            youtubeVideoId: uploadOutcome.videoId,
            youtubeVideoUrl: uploadOutcome.videoUrl || `https://youtube.com/shorts/${uploadOutcome.videoId}`,
            driveFileId: uploadOutcome.driveFileId,
            driveFileUrl: uploadOutcome.driveFileUrl,
            dateStr,
            processedAtIso: new Date(nowMs).toISOString(),
            receipt: uploadOutcome.receipt,
          });
          if (registryClaimed) {
            try {
              await GlobalDuplicatePreventionService.recordSuccessfulPublication({
                shortcode: reel.shortcode,
                youtubeVideoId: uploadOutcome.videoId,
                youtubeVideoUrl: uploadOutcome.videoUrl || `https://youtube.com/shorts/${uploadOutcome.videoId}`,
                driveFileId: uploadOutcome.driveFileId || reel.drive_file_id || undefined,
              });
            } catch {}
          }
          try {
            await GlobalPublishingGateService.recordConfirmedGlobalPublish({
              nowMs,
              dateStrOverride: dateStr,
              dailyLimit: effectiveGlobalDailyLimit,
              youtubeVideoId: uploadOutcome.videoId,
              shortcode: reel.shortcode,
              reelId: reel.id,
              driveFileId: uploadOutcome.driveFileId || reel.drive_file_id || undefined,
              reservationId,
            });
          } catch {}
          await GlobalPublishingGateService.confirmPublishReservation(reservationId, {
            youtubeVideoId: uploadOutcome.videoId,
            shortcode: reel.shortcode,
            confirmedAtMs: nowMs,
          });
          reservationSettled = true;

          processedCount++;
          results.push({
            reelId: reel.id,
            shortcode: reel.shortcode,
            historicalPosition: reel.historical_position,
            outcome: 'SUCCESS',
            videoId: uploadOutcome.videoId,
          });
        } else {
          // Upload failed: do not advance checkpoint and release slot reservation safely
          await GlobalPublishingGateService.releasePublishReservation(reservationId);
          reservationSettled = true;
          await BackfillRepository.recordReelFailure({
            reelId: reel.id,
            profileId,
            errorMessage: uploadOutcome.error || 'YouTube Shorts upload failed.',
          });
          if (registryClaimed) {
            try {
              await Repository.upsertUploadRegistry({
                shortcode: reel.shortcode,
                reel_id: `reel_${reel.shortcode}`,
                publishing_status: 'FAILED',
              });
            } catch {}
          }

          failedCount++;
          results.push({
            reelId: reel.id,
            shortcode: reel.shortcode,
            historicalPosition: reel.historical_position,
            outcome: 'FAILED',
            error: uploadOutcome.error,
          });

          // Preservation guarantee: Do not skip failed reels silently
          stopReason = `Processing paused at Reel ${reel.shortcode} (position ${reel.historical_position}) due to failure: ${uploadOutcome.error}`;
          break;
        }
      } catch (execErr) {
        const errorMsg = (execErr as Error).message || String(execErr);
        await GlobalPublishingGateService.releasePublishReservation(reservationId);
        reservationSettled = true;
        if (claimedReel) {
          await BackfillRepository.recordReelFailure({
            reelId: claimedReel.id,
            profileId,
            errorMessage: errorMsg,
          });
          if (registryClaimed) {
            try {
              await Repository.upsertUploadRegistry({
                shortcode: claimedReel.shortcode,
                reel_id: `reel_${claimedReel.shortcode}`,
                publishing_status: 'FAILED',
              });
            } catch {}
          }
          failedCount++;
          results.push({
            reelId: claimedReel.id,
            shortcode: claimedReel.shortcode,
            historicalPosition: claimedReel.historical_position,
            outcome: 'FAILED',
            error: errorMsg,
          });
          stopReason = `Execution error at Reel ${claimedReel.shortcode}: ${errorMsg}`;
        } else {
          failedCount++;
          stopReason = `Execution error: ${errorMsg}`;
        }
        break;
      } finally {
        if (reservationId && !reservationSettled) {
          await GlobalPublishingGateService.releasePublishReservation(reservationId);
        }
      }
    }

    const currentCheckpoint = await BackfillRepository.getCheckpoint(profileId);

    return {
      success: failedCount === 0,
      processedCount,
      failedCount,
      pausedQuota,
      lastPosition: currentCheckpoint?.last_completed_position || 0,
      reason: stopReason,
      results,
    };
  }

  /**
   * Discovers and enqueues new Reels discovered during continuous profile monitoring.
   * Enqueues into NEW_ARRIVAL queue; preserves historical positions and checkpoint 100% intact!
   */
  static async monitorNewArrivals(
    profileId: string,
    options?: {
      customHtml?: string;
      customCandidates?: DiscoveredReelCandidate[];
    }
  ): Promise<{
    newArrivalsCount: number;
    duplicatesSkipped: number;
    discoveryStatus: string;
    error?: string;
  }> {
    const profile = await BackfillRepository.getProfileById(profileId);
    if (!profile) {
      return { newArrivalsCount: 0, duplicatesSkipped: 0, discoveryStatus: 'FAILED', error: 'Profile not found.' };
    }

    const discovery = await this.discoverProfileReels(profile.profile_url, profile.username, options);
    if (!discovery.success) {
      return {
        newArrivalsCount: 0,
        duplicatesSkipped: 0,
        discoveryStatus: discovery.status,
        error: discovery.error,
      };
    }

    const res = await BackfillRepository.saveDiscoveredReels(
      profileId,
      discovery.reels,
      discovery.provider,
      false // isInitialHistorical = false => NEW_ARRIVAL queue
    );

    return {
      newArrivalsCount: res.newArrivals,
      duplicatesSkipped: res.skippedDuplicates,
      discoveryStatus: 'DISCOVERED',
    };
  }

  /**
   * Safe default upload adapter for non-production / simulation environments
   */
  public static async defaultSafeUploadAdapter(reel: BackfillReel): Promise<UploadResult> {
    if (process.env.NODE_ENV === 'production' || process.env.AUTOSHORTS_PRODUCTION_MODE === 'true') {
      throw new Error('[SECURITY_VIOLATION] Mock upload adapter cannot be executed in production environment.');
    }
    const mockId = `yt_backfill_${reel.shortcode}`;
    return {
      success: true,
      videoId: mockId,
      videoUrl: `https://youtube.com/shorts/${mockId}`,
      driveFileId: `drive_backfill_${reel.shortcode}`,
      driveFileUrl: `https://drive.google.com/file/d/drive_backfill_${reel.shortcode}/view`,
    };
  }

  /**
   * Retrieves aggregated dashboard summary for UI rendering.
   */
  static async getDashboardSummary(profileId?: string): Promise<BackfillDashboardSummary> {
    return BackfillRepository.getDashboardSummary(profileId);
  }
  /**
   * Constructs an authorized production upload adapter that wires:
   * 1. Media resolution & in-RAM MP4 validation (zero disk writes)
   * 2. Resumable Google Drive archival to 'AutoShorts Backfill' folder with deduplication
   * 3. YouTube Shorts upload with server-side enforced private visibility
   * 4. Verification and cryptographic HMAC receipt generation
   */
  public static createProductionUploadAdapter(params: {
    googleAccessToken: string;
    targetChannelId: string;
    receiptSigningSecret?: string;
    geminiApiKey?: string;
  }): BackfillUploadAdapter {
    return async (reel: BackfillReel): Promise<UploadResult> => {
      // 1. Resolve media source
      let mediaUrl = reel.media_source_url;
      if (!mediaUrl) {
        const res = await MediaResolver.resolveReel(reel.canonical_url);
        if (res.success && res.mediaUrl) {
          mediaUrl = res.mediaUrl;
        } else {
          return {
            success: false,
            error: `WAITING_FOR_AUTHORIZED_MEDIA: Unable to resolve media for ${reel.shortcode}: ${res.reason}`,
          };
        }
      }

      // 2. Validate media stream in RAM
      const val = await MediaResolver.validateMediaStream(mediaUrl);
      if (!val.isValid && val.status !== 'MEDIA_AVAILABLE') {
        return {
          success: false,
          error: `${val.status}: ${val.error || 'Media stream validation failed'}`,
        };
      }

      // 3. Google Drive Archival
      let driveFileId = reel.drive_file_id;
      let driveFileUrl = reel.drive_file_url;
      const fileName = `instagram_${reel.shortcode}.mp4`;
      if (!driveFileId) {
        const folderId = await GoogleDriveService.getOrCreateFolder(
          'AutoShorts Backfill',
          params.googleAccessToken
        );
        const driveRes = await GoogleDriveService.streamVideoToDrive(
          mediaUrl,
          fileName,
          folderId,
          params.googleAccessToken
        );
        driveFileId = driveRes.fileId;
        driveFileUrl = driveRes.webViewLink || `https://drive.google.com/file/d/${driveRes.fileId}/view`;
      }

      // 4. Generate & validate original AI YouTube metadata from the Drive video (never fall back to IG caption)
      const geminiKey = resolveGeminiApiKey(params.geminiApiKey);
      let aiMeta;
      try {
        aiMeta = await TopicMetadataService.resolveDriveVideoMetadata({
          driveFileId,
          driveFileName: fileName,
          driveAccessToken: params.googleAccessToken,
          geminiApiKey: geminiKey || undefined,
          originalCaption: reel.caption || undefined,
        });
        if (aiMeta.originalityStatus === 'FAILED') {
          return {
            success: false,
            error: `[AI_METADATA_HOLD] Originality validation failed: ${aiMeta.originalityReason || 'Generated metadata too similar to Instagram caption'}`,
          };
        }
      } catch (aiErr: any) {
        return {
          success: false,
          error: `[AI_METADATA_HOLD] ${aiErr?.message || 'Gemini metadata generation failed'}`,
        };
      }

      // 5. YouTube Shorts Upload from Google Drive (Strictly Private, validated AI metadata only)
      const privacy = enforceServerSidePrivateVisibility('private');
      const ytUpload = await YouTubeService.streamVideoToYouTube(
        GoogleDriveService.getMediaDownloadUrl(driveFileId),
        {
          title: aiMeta.title,
          description: aiMeta.description,
          tags: aiMeta.tags,
          categoryId: aiMeta.categoryId || '24',
          requireValidatedMetadata: true,
          privacyStatus: privacy,
        },
        params.googleAccessToken,
        {
          sourceHeaders: GoogleDriveService.getAuthHeaders(params.googleAccessToken),
        }
      );

      if (!ytUpload.videoId || !isGenuineYouTubeVideoId(ytUpload.videoId)) {
        return {
          success: false,
          uncertain: true,
          videoId: ytUpload.videoId,
          error: 'YouTube upload response did not return a verified genuine video ID.',
        };
      }

      // 5. Generate HMAC-SHA256 durable upload receipt
      const secret = params.receiptSigningSecret || process.env.RECEIPT_SIGNING_SECRET;
      const receipt = createProductionReceipt({
        profileId: reel.profile_id,
        reelId: reel.id,
        shortcode: reel.shortcode,
        attemptId: crypto.randomUUID(),
        channelId: params.targetChannelId,
        youtubeVideoId: ytUpload.videoId,
        attemptTag: `backfill_${reel.shortcode}_${Date.now()}`,
        signingSecret: secret,
      });

      return {
        success: true,
        videoId: ytUpload.videoId,
        videoUrl: ytUpload.videoUrl || `https://youtube.com/shorts/${ytUpload.videoId}`,
        driveFileId: driveFileId || undefined,
        driveFileUrl: driveFileUrl || undefined,
        receipt,
      };
    };
  }
}
