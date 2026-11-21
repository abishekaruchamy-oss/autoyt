import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { InstagramBackfillService } from '@/server/backfill/InstagramBackfillService';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = await request.json().catch(() => ({}));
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
      { success: true, ...result },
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
