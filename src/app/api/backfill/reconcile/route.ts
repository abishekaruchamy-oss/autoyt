import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { BackfillRepository } from '@/server/backfill/BackfillRepository';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as any;
    const { reelId, profileId, confirmedVideoId, receipt } = body || {};

    if (!reelId || !profileId) {
      return NextResponse.json(
        { success: false, error: 'reelId and profileId are required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await BackfillRepository.reconcileUncertainUpload(
      reelId,
      profileId,
      confirmedVideoId,
      receipt
    );

    return NextResponse.json(
      { success: true, ...result },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Unexpected error reconciling upload.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
