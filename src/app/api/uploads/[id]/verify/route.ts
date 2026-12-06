import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { PipelineService } from '@/server/services/pipelineService';

/**
 * GET / POST /api/uploads/[id]/verify
 * Strictly read-only post-upload verification:
 * inspects archived Google Drive MP4 stream headers + YouTube Data API v3 status/duration/Shorts eligibility.
 * NEVER triggers YouTube `videos.insert` or retries uploads.
 */
async function handleVerify(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { id } = await context.params;
    const report = await PipelineService.verifyPublishedUpload(id, {
      maxPollAttempts: 3,
      totalTimeoutMs: 18000,
    });
    return NextResponse.json(
      { success: true, ...report },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    const safeMsg = sanitizeErrorMessage(error, 'Failed to verify uploaded media and YouTube status.');
    const status = /not found/i.test(safeMsg) ? 404 : 500;
    return NextResponse.json(
      { success: false, error: safeMsg },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleVerify(request, context);
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  return handleVerify(request, context);
}
