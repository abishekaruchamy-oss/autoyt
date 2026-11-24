import { NextRequest, NextResponse } from 'next/server';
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
  try {
    const { shortcode } = await params;
    const reel = await Repository.getMasterReelByShortcode(shortcode);
    if (!reel) {
      return NextResponse.json(
        { success: false, error: 'Reel not found.' },
        { status: 404 }
      );
    }

    const driveToken = await getValidDriveAccessToken();
    if (!driveToken) {
      return NextResponse.json(
        { success: false, error: 'Google Drive is not connected or token expired.' },
        { status: 401 }
      );
    }

    const result = await ApifyMediaStreamingService.archiveReelToDrive(reel, driveToken);
    return NextResponse.json(result, { status: result.success ? 200 : 400 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Archiving failed' },
      { status: 500 }
    );
  }
}
