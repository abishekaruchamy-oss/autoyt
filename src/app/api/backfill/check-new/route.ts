import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { InstagramBackfillService } from '@/server/backfill/InstagramBackfillService';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  if (
    process.env.DISABLE_AUTOMATIC_BACKFILL === 'true' ||
    process.env.PASSIVE_STAGING_MODE === 'true' ||
    process.env.ENVIRONMENT === 'staging'
  ) {
    return NextResponse.json(
      { success: false, error: 'Passive staging mode: monitoring new arrivals is disabled in staging.' },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const body = (await request.json().catch(() => ({}))) as any;
    const { profileId } = body;

    if (!profileId) {
      return NextResponse.json(
        { success: false, error: 'profileId is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const res = await InstagramBackfillService.monitorNewArrivals(profileId);

    return NextResponse.json(
      { success: true, ...res },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Failed to monitor new arrivals for profile.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
