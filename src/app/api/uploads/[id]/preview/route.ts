import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { getValidDriveAccessToken } from '@/server/services/googleAuthService';
import { GoogleDriveService } from '@/server/services/googleDriveService';

/**
 * GET /api/uploads/[id]/preview
 * Zero-local-SSD streaming proxy that lets authenticated admins preview the
 * Google Drive-archived Reel video inside the Publish Now confirmation dialog.
 */
export async function GET(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { id } = await context.params;
    const job = await Repository.getUploadJobById(id);
    if (!job || !job.drive_file_id) {
      return NextResponse.json(
        { success: false, error: 'Google Drive video preview is unavailable for this job.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const driveToken = await getValidDriveAccessToken();
    const driveUrl = GoogleDriveService.getMediaDownloadUrl(job.drive_file_id);
    const headers: Record<string, string> = {
      ...GoogleDriveService.getAuthHeaders(driveToken),
    };
    const rangeHeader = request.headers.get('range');
    if (rangeHeader) {
      headers.Range = rangeHeader;
    }

    const upstream = await fetch(driveUrl, { headers });
    if (!upstream.ok && upstream.status !== 206) {
      return NextResponse.json(
        { success: false, error: `Failed to stream Drive video preview (HTTP ${upstream.status}).` },
        { status: upstream.status === 404 ? 404 : 502, headers: NO_STORE_HEADERS }
      );
    }

    const respHeaders = new Headers(NO_STORE_HEADERS);
    respHeaders.set('Content-Type', upstream.headers.get('content-type') || 'video/mp4');
    respHeaders.set('Accept-Ranges', 'bytes');
    const contentLen = upstream.headers.get('content-length');
    if (contentLen) respHeaders.set('Content-Length', contentLen);
    const contentRange = upstream.headers.get('content-range');
    if (contentRange) respHeaders.set('Content-Range', contentRange);

    return new NextResponse(upstream.body, {
      status: upstream.status,
      headers: respHeaders,
    });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to stream video preview.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
