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
      { success: false, error: 'Passive staging mode: profile backfill processing is disabled in staging.' },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const body = (await request.json().catch(() => ({}))) as any;
    const { profileId, maxItems, allowRetryFailed } = body;

    if (!profileId || typeof profileId !== 'string') {
      return NextResponse.json(
        { success: false, error: 'profileId is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await InstagramBackfillService.runDailyBatch(profileId, {
      maxItems: typeof maxItems === 'number' ? maxItems : 5,
      allowRetryFailed: Boolean(allowRetryFailed),
    });

    return NextResponse.json(
      { ...result },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Unexpected error processing daily backfill batch.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
