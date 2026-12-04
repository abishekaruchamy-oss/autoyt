import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import {
  NO_STORE_HEADERS,
  evaluatePassiveSafetyPolicy,
  isProductionRuntime,
  sanitizeErrorMessage,
  sanitizeUploadJobForApi,
} from '@/lib/security';
import { PipelineService } from '@/server/services/pipelineService';
import { GlobalDuplicatePreventionService } from '@/server/services/globalDuplicatePreventionService';
import { Repository } from '@/server/db/repository';
import { ReelSubmissionPayload } from '@/types';
import { extractReelShortcode } from '@/server/media/MediaResolver';
import { buildSubmissionStageSummary } from '@/server/ingestion/unifiedIngestion';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json()) as ReelSubmissionPayload;

    const {
      reelUrl,
      directVideoUrl,
      driveFileId,
      acquisitionProvider,
      idempotencyKey,
      captionOverride,
      visibility,
      confirmedRights,
      rightsEvidence,
      rightsOperatorIdentity,
      controlledOneTimeUpload,
      oneShotTestJustification,
      sandbox,
    } = body;

    if (isProductionRuntime() && (sandbox || controlledOneTimeUpload)) {
      return NextResponse.json(
        { success: false, error: 'Sandbox and controlled one-shot upload bypasses are strictly forbidden in production.' },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    // 1. URL Presence & Format Validation
    if (!reelUrl || typeof reelUrl !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Instagram Reel URL is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const extraction = extractReelShortcode(reelUrl);
    if (!extraction.isValid || !extraction.shortcode) {
      return NextResponse.json(
        {
          success: false,
          error:
            extraction.error ||
            'Invalid Instagram Reel URL. Format must be e.g. https://www.instagram.com/reel/C3b4XyzABC1/',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const prepareForManualPublish = Boolean(body.prepareForManualPublish);

    // Explicit rejection (`confirmedRights: false`) always fails closed at submission.
    // When `confirmedRights` is omitted (normal zero-checkbox UI), backend resolves creator source
    // and either auto-confirms via active scoped `source_authorizations` OR holds cleanly in `WAITING_FOR_AUTHORIZATION`.
    if (confirmedRights === false) {
      return NextResponse.json(
        {
          success: false,
          error:
            'Compliance requirement: Explicit per-Reel copyright or distribution rights confirmation was declined.',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const safetyPolicy = evaluatePassiveSafetyPolicy();
    const isOneShotRequested = Boolean(controlledOneTimeUpload);
    if (isOneShotRequested) {
      const cleanJustification = typeof oneShotTestJustification === 'string' ? oneShotTestJustification.trim() : '';
      const cleanNonce = typeof idempotencyKey === 'string' ? idempotencyKey.trim() : '';
      if (!cleanJustification || !cleanNonce) {
        return NextResponse.json(
          {
            success: false,
            error: 'Controlled one-shot test upload requires both idempotencyKey (single-use nonce) and oneShotTestJustification.',
          },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
      const claim = await Repository.claimControlledOneShotExecution({
        nonce: cleanNonce,
        shortcode: extraction.shortcode,
        justification: cleanJustification,
        actor: rightsOperatorIdentity || 'operator-admin',
        flags: {
          PASSIVE_STAGING_MODE: safetyPolicy.passiveMode,
          DISABLE_AUTOMATIC_UPLOADS: safetyPolicy.automaticUploadsDisabled,
        },
      });
      if (!claim.claimed) {
        return NextResponse.json(
          { success: false, error: claim.reason || 'Controlled one-shot test token already consumed.' },
          { status: 409, headers: NO_STORE_HEADERS }
        );
      }
    }

    const payload: ReelSubmissionPayload = {
      reelUrl,
      directVideoUrl: directVideoUrl || undefined,
      driveFileId: driveFileId || undefined,
      acquisitionProvider: acquisitionProvider || 'AUTO',
      idempotencyKey: idempotencyKey || undefined,
      captionOverride: captionOverride || undefined,
      visibility: visibility || undefined,
      ...(confirmedRights === true ? { confirmedRights: true } : {}),
      rightsEvidence: rightsEvidence || undefined,
      rightsOperatorIdentity: rightsOperatorIdentity || undefined,
      prepareForManualPublish,
      autoQueueWhenScheduleActive: body.autoQueueWhenScheduleActive ?? true,
      controlledOneTimeUpload: isOneShotRequested,
      oneShotTestJustification: oneShotTestJustification || undefined,
    };

    const [preDup, existingPreJob] = await Promise.all([
      GlobalDuplicatePreventionService.checkGlobalDuplicate(extraction.shortcode),
      Repository.getUploadJobByShortcode(extraction.shortcode),
    ]);
    const wasAlreadyPublished =
      Boolean(preDup.isDuplicate && preDup.status === 'DUPLICATE_ALREADY_PUBLISHED' && preDup.youtubeVideoId) ||
      Boolean(existingPreJob?.status === 'COMPLETED' && existingPreJob?.youtube_video_id);

    const job = await PipelineService.processSubmission(payload, {
      sandbox: Boolean(sandbox),
      requireAiMetadata: !sandbox,
      holdUnauthorizedSubmission: confirmedRights === undefined,
      controlledOneTimeUpload: isOneShotRequested,
      controlledOneShotTargetShortcode: isOneShotRequested ? extraction.shortcode : undefined,
    });

    let fallbackMeta: {
      fallback_triggered?: boolean;
      primary_failure_status?: string | null;
      apify_run_id?: string | null;
      fallback_cost_usd?: number | null;
    } = {};
    if (job.stage_retries_json) {
      try {
        fallbackMeta = JSON.parse(job.stage_retries_json);
      } catch {}
    }

    const stageSummary = buildSubmissionStageSummary(job);
    const isDuplicate = Boolean(
      job.youtube_video_id &&
        job.status === 'COMPLETED' &&
        (job.id.startsWith('dup_') || wasAlreadyPublished)
    );
    const isWaitingForAuthorization = job.status === 'WAITING_FOR_AUTHORIZATION';
    const isQueuedForUpload =
      job.status === 'QUEUED_FOR_UPLOAD' ||
      job.status === 'METADATA_VALIDATED' ||
      job.status === 'DRIVE_ARCHIVED';
    const isYoutubeProcessing =
      job.status === 'YOUTUBE_PROCESSING' || job.status === 'VERIFYING_YOUTUBE_PUBLICATION';
    const isRetryScheduled = job.status === 'FAILED_RETRYING';
    const isPaused =
      !isWaitingForAuthorization &&
      (job.status === 'MEDIA_AVAILABLE' || job.status === 'STORED_IN_DRIVE') &&
      Boolean(
        job.error_details?.includes('Publishing schedule is currently paused') ||
          (!job.youtube_video_id && job.status === 'STORED_IN_DRIVE')
      );
    const isWaitingForMedia = job.status === 'WAITING_FOR_AUTHORIZED_MEDIA';
    const isBudgetExhausted = Boolean(job.error_details?.includes('APIFY_BUDGET_EXHAUSTED'));
    const isFailed = job.status === 'FAILED' || job.status === 'PERMANENTLY_FAILED';
    const fallbackTriggered = Boolean(
      job.resolved_provider === 'APIFY_FALLBACK' || fallbackMeta.fallback_triggered
    );

    const apifyBudget = await Repository.getApifyMonthlyBudgetSummary().catch(() => null);

    const message = isDuplicate
      ? `Reel #${extraction.shortcode} was already published to YouTube (Video ID: ${job.youtube_video_id}). Duplicate upload prevented.`
      : isBudgetExhausted
      ? job.error_details || 'Monthly Apify $5.00 budget limit reached (APIFY_BUDGET_EXHAUSTED).'
      : isWaitingForAuthorization
      ? job.error_details || `Reel #${extraction.shortcode} from @${job.account_username} is held in WAITING_FOR_AUTHORIZATION until its source is authorized in Settings or approved below.`
      : isFailed
      ? job.permanent_failure_reason || job.error_details || `Reel #${extraction.shortcode} processing failed.`
      : isRetryScheduled
      ? job.error_details || `Reel #${extraction.shortcode} encountered a temporary error and is scheduled for automatic retry.`
      : isQueuedForUpload
      ? `Reel #${extraction.shortcode} archived to Google Drive and AI metadata validated. Queued automatically for YouTube Shorts upload.`
      : isYoutubeProcessing
      ? `Reel #${extraction.shortcode} uploaded to YouTube (${job.youtube_video_id}); verifying processing and Shorts eligibility.`
      : job.status === 'STORED_IN_DRIVE' && !job.youtube_video_id
      ? `Reel #${extraction.shortcode} archived to Google Drive and validated${fallbackTriggered ? ' (via Automatic Apify Fallback)' : ''}. Scheduled auto-publishing is paused in Settings.`
      : isPaused
      ? `Reel #${extraction.shortcode} received and media verified${fallbackTriggered ? ' (via Automatic Apify Fallback)' : ''}. Publishing schedule is currently paused (is_enabled = 0). Held ready without publishing.`
      : isWaitingForMedia
      ? stageSummary.honestMessage
      : `Reel #${extraction.shortcode} processed (${stageSummary.currentStage}${fallbackTriggered ? ', Auto Apify Fallback' : ''}). Current state: ${job.status}`;

    return NextResponse.json(
      {
        success: !isFailed,
        duplicate: isDuplicate,
        paused: isPaused,
        waitingForAuthorization: isWaitingForAuthorization,
        queuedForUpload: isQueuedForUpload,
        youtubeProcessing: isYoutubeProcessing,
        retryScheduled: isRetryScheduled,
        budgetExhausted: isBudgetExhausted,
        fallbackTriggered,
        provider: job.resolved_provider || null,
        primaryFailureStatus: fallbackMeta.primary_failure_status || null,
        apifyRunId: fallbackMeta.apify_run_id || null,
        fallbackCostUsd: fallbackMeta.fallback_cost_usd ?? null,
        apifyBudget,
        requiresManualMedia: stageSummary.requiresManualAction || isWaitingForAuthorization,
        mediaRetrieved: stageSummary.mediaRetrieved,
        stage: stageSummary.currentStage,
        stageSummary,
        status: isDuplicate
          ? 'DUPLICATE_ALREADY_PUBLISHED'
          : isBudgetExhausted
          ? 'APIFY_BUDGET_EXHAUSTED'
          : job.status,
        message,
        ...(isFailed ? { error: message } : {}),
        drive_file_id: job.drive_file_id,
        drive_file_url: job.drive_file_url,
        youtube_video_id: job.youtube_video_id,
        youtube_video_url: job.youtube_video_url,
        job: sanitizeUploadJobForApi(job),
      },
      {
        status: isBudgetExhausted ? 402 : 200,
        headers: NO_STORE_HEADERS,
      }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to process Reel submission.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
