import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { BackfillRepository } from '@/server/backfill/BackfillRepository';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as any;
    const { profileId } = body;

    if (!profileId) {
      return NextResponse.json(
        { success: false, error: 'profileId is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    await BackfillRepository.updateProfile(profileId, { is_paused: false });
    await BackfillRepository.updateCheckpoint(profileId, { status: 'IDLE' });

    return NextResponse.json(
      { success: true, message: `Profile ${profileId} backfill operations resumed.` },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to resume backfill operations.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
