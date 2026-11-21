import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { InstagramBackfillService } from '@/server/backfill/InstagramBackfillService';

export async function GET(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const url = new URL(request.url);
    const profileId = url.searchParams.get('profileId') || undefined;

    const summary = await InstagramBackfillService.getDashboardSummary(profileId);

    return NextResponse.json(
      { success: true, ...summary },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Failed to fetch backfill dashboard summary.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
