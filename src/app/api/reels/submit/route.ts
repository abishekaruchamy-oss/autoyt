import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, isProductionRuntime, sanitizeErrorMessage, sanitizeUploadJobForApi } from '@/lib/security';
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
      sandbox,
    } = body;

    if (isProductionRuntime() && sandbox) {
      return NextResponse.json(
        { success: false, error: 'Sandbox bypass is strictly forbidden in production.' },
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

    // 2. Mandatory Explicit Per-Reel Rights Confirmation Check (standing policy does NOT bypass)
    if (!confirmedRights) {
      return NextResponse.json(
        {
          success: false,
          error:
            'Compliance requirement: Explicit per-Reel copyright or distribution rights confirmation is required before processing (standing declaration alone does not authorize third-party Reels).',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const payload: ReelSubmissionPayload = {
      reelUrl,
      directVideoUrl: directVideoUrl || undefined,
      driveFileId: driveFileId || undefined,
      acquisitionProvider: acquisitionProvider || 'AUTO',
      idempotencyKey: idempotencyKey || undefined,
      captionOverride: captionOverride || undefined,
      visibility: visibility || undefined,
      confirmedRights: true,
      rightsEvidence: rightsEvidence || undefined,
      rightsOperatorIdentity: rightsOperatorIdentity || undefined,
      prepareForManualPublish: Boolean(body.prepareForManualPublish),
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
    const isPaused =
      (job.status === 'MEDIA_AVAILABLE' || job.status === 'STORED_IN_DRIVE') &&
      Boolean(
        job.error_details?.includes('Publishing schedule is currently paused') ||
          (!job.youtube_video_id && job.status === 'STORED_IN_DRIVE')
      );
    const isWaitingForMedia = job.status === 'WAITING_FOR_AUTHORIZED_MEDIA';
    const isBudgetExhausted = Boolean(job.error_details?.includes('APIFY_BUDGET_EXHAUSTED'));
    const isFailed = job.status === 'FAILED';
    const fallbackTriggered = Boolean(
      job.resolved_provider === 'APIFY_FALLBACK' || fallbackMeta.fallback_triggered
    );

    const apifyBudget = await Repository.getApifyMonthlyBudgetSummary().catch(() => null);

    const message = isDuplicate
      ? `Reel #${extraction.shortcode} was already published to YouTube (Video ID: ${job.youtube_video_id}). Duplicate upload prevented.`
      : isBudgetExhausted
      ? job.error_details || 'Monthly Apify $5.00 budget limit reached (APIFY_BUDGET_EXHAUSTED).'
      : isFailed
      ? job.error_details || `Reel #${extraction.shortcode} processing failed.`
      : job.status === 'STORED_IN_DRIVE' && !job.youtube_video_id
      ? `Reel #${extraction.shortcode} archived to Google Drive and prepared for preview${fallbackTriggered ? ' (via Automatic Apify Fallback)' : ''}. Scheduled publishing is paused; review metadata and trigger Publish Now when ready.`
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
        budgetExhausted: isBudgetExhausted,
        fallbackTriggered,
        provider: job.resolved_provider || null,
        primaryFailureStatus: fallbackMeta.primary_failure_status || null,
        apifyRunId: fallbackMeta.apify_run_id || null,
        fallbackCostUsd: fallbackMeta.fallback_cost_usd ?? null,
        apifyBudget,
        requiresManualMedia: stageSummary.requiresManualAction,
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
