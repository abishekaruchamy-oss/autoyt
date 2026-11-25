import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const updated = await Repository.updatePublishingScheduleSettings({ is_enabled: false });
    return NextResponse.json(
      {
        success: true,
        message: 'Publishing schedule paused. Automated Shorts publishing is temporarily suspended.',
        settings: updated,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to pause publishing schedule.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
