import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, isProductionRuntime, sanitizeErrorMessage, sanitizeUploadJobForApi } from '@/lib/security';
import { PipelineService } from '@/server/services/pipelineService';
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

    // 2. Mandatory Copyright / Distribution Rights Policy Check (Standing Declaration OR explicit per-request confirmation)
    const standingRightsActive = await Repository.hasActiveRightsDeclaration();
    if (!confirmedRights && !standingRightsActive) {
      return NextResponse.json(
        {
          success: false,
          error:
            'Compliance requirement: Activate your standing content-rights declaration in Settings or confirm rights before processing.',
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
      confirmedRights: Boolean(confirmedRights || standingRightsActive),
    };

    const job = await PipelineService.processSubmission(payload, {
      sandbox: Boolean(sandbox),
    });

    const stageSummary = buildSubmissionStageSummary(job);
    const isDuplicate = Boolean(job.youtube_video_id && job.status === 'COMPLETED' && job.id.startsWith('dup_'));
    const isPaused = job.status === 'MEDIA_AVAILABLE' && Boolean(job.error_details?.includes('Publishing schedule is currently paused'));
    const isWaitingForMedia = job.status === 'WAITING_FOR_AUTHORIZED_MEDIA';
    const message = isDuplicate
      ? `Reel #${extraction.shortcode} was already published to YouTube (Video ID: ${job.youtube_video_id}). Duplicate upload prevented.`
      : isPaused
      ? `Reel #${extraction.shortcode} received, archived/validated cleanly. Publishing schedule is currently paused (is_enabled = 0). Held ready without publishing.`
      : isWaitingForMedia
      ? stageSummary.honestMessage
      : `Reel #${extraction.shortcode} processed (${stageSummary.currentStage}). Current state: ${job.status}`;

    return NextResponse.json(
      {
        success: true,
        duplicate: isDuplicate,
        paused: isPaused,
        requiresManualMedia: stageSummary.requiresManualAction,
        mediaRetrieved: stageSummary.mediaRetrieved,
        stage: stageSummary.currentStage,
        stageSummary,
        status: isDuplicate ? 'DUPLICATE_ALREADY_PUBLISHED' : job.status,
        message,
        youtube_video_id: job.youtube_video_id,
        youtube_video_url: job.youtube_video_url,
        job: sanitizeUploadJobForApi(job),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to process Reel submission.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
