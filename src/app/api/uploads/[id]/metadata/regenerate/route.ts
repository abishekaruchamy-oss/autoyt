import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage, sanitizeUploadJobForApi } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { AiMetadataCoordinator } from '@/server/services/aiMetadataCoordinator';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { id } = await context.params;
    const job = await Repository.getUploadJobById(id);
    if (!job) {
      return NextResponse.json(
        { success: false, error: 'Upload job not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    if (job.status === 'COMPLETED' && job.youtube_video_id) {
      return NextResponse.json(
        {
          success: false,
          error: `Reel #${job.shortcode || job.reel_id} has already been published to YouTube (${job.youtube_video_id}). Metadata cannot be regenerated after publication.`,
          job: sanitizeUploadJobForApi(job),
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    if (!job.drive_file_id) {
      return NextResponse.json(
        {
          success: false,
          error: `Reel #${job.shortcode || job.reel_id} must be archived in Google Drive before generating AI video metadata. Click Recover first.`,
          job: sanitizeUploadJobForApi(job),
        },
        { status: 409, headers: NO_STORE_HEADERS }
      );
    }

    let body: { model?: string } = {};
    try {
      body = (await request.json()) as { model?: string };
    } catch {
      // Optional JSON body
    }

    const metadata = await AiMetadataCoordinator.ensureValidatedMetadataForJob(id, {
      forceRegenerate: true,
      holdJobStatusOnFailure: true,
      model: body.model,
    });

    const updatedJob = (await Repository.getUploadJobById(id)) || job;

    return NextResponse.json(
      {
        success: true,
        message: `Generated and validated original YouTube metadata via ${metadata.aiModel} (similarity ${(
          metadata.similarityScore * 100
        ).toFixed(0)}%).`,
        metadata,
        job: sanitizeUploadJobForApi(updatedJob),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err) {
    const { id } = await context.params;
    const failedJob = await Repository.getUploadJobById(id).catch(() => null);
    const safeMsg = sanitizeErrorMessage(err, 'Failed to regenerate AI YouTube metadata.');
    const status = safeMsg.includes('VALIDATION_FAILED') || safeMsg.includes('Originality validation failed') ? 422 : 500;
    return NextResponse.json(
      {
        success: false,
        error: safeMsg,
        held: true,
        job: failedJob ? sanitizeUploadJobForApi(failedJob) : null,
      },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
