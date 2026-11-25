import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { ApifyMediaStreamingService } from '@/server/services/apifyMediaStreamingService';
import { getValidDriveAccessToken } from '@/server/services/googleAuthService';

export const runtime = 'nodejs';

/**
 * POST /api/reels/[shortcode]/archive
 * Streams an eligible Reel directly into Google Drive with zero local SSD footprint.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ shortcode: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { shortcode } = await params;
    const reel = await Repository.getMasterReelByShortcode(shortcode);
    if (!reel) {
      return NextResponse.json(
        { success: false, error: 'Reel not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const driveToken = await getValidDriveAccessToken();
    if (!driveToken) {
      return NextResponse.json(
        { success: false, error: 'Google Drive is not connected or token expired.' },
        { status: 401, headers: NO_STORE_HEADERS }
      );
    }

    const result = await ApifyMediaStreamingService.archiveReelToDrive(reel, driveToken);
    return NextResponse.json(result, {
      status: result.success ? 200 : 400,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Archiving failed') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
