import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { InstagramExportBackfillProvider } from '@/server/backfill/providers/InstagramExportBackfillProvider';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as any;
    const { exportJson, exportUrl, username } = body;

    if (!exportJson && !exportUrl) {
      return NextResponse.json(
        { success: false, error: 'exportJson or exportUrl is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const provider = new InstagramExportBackfillProvider();
    const result = await provider.discoverReels(
      `https://www.instagram.com/${username || 'creator'}/`,
      username || 'creator',
      {
        exportJson,
        exportUrl,
      }
    );

    if (!result.success) {
      return NextResponse.json(
        {
          success: false,
          status: result.status,
          error: result.error,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        count: result.reels.length,
        sample: result.reels.slice(0, 5),
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Failed to parse Instagram export.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
