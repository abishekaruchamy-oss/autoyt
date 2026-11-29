import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage, sanitizeUploadJobForApi } from '@/lib/security';
import { PipelineService } from '@/server/services/pipelineService';
import { isValidPublicMediaUrl } from '@/server/media/MediaResolver';

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { id } = await context.params;
    let body: { directVideoUrl?: string; disableApifyFallback?: boolean } = {};
    try {
      body = (await request.json()) as typeof body;
    } catch {
      // Optional JSON payload
    }

    if (body.directVideoUrl) {
      const check = isValidPublicMediaUrl(body.directVideoUrl);
      if (!check.isValid) {
        return NextResponse.json(
          { success: false, error: `Invalid direct media URL: ${check.error}` },
          { status: 400, headers: NO_STORE_HEADERS }
        );
      }
    }

    const report = await PipelineService.diagnoseAndRecoverPendingJob(id, {
      directVideoUrl: body.directVideoUrl,
      disableApifyFallback: body.disableApifyFallback,
    });

    return NextResponse.json(
      {
        success: report.outcome === 'RECOVERED_TO_DRIVE' || report.outcome === 'ALREADY_PUBLISHED',
        ...report,
        job: sanitizeUploadJobForApi(report.job),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    const safeMsg = sanitizeErrorMessage(error, 'Failed to diagnose pending upload job.');
    const status = /not found/i.test(safeMsg) ? 404 : 500;
    return NextResponse.json(
      { success: false, error: safeMsg },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
