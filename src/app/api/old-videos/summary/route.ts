import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { OldVideosManagerService } from '@/server/services/oldVideosManagerService';

export const runtime = 'nodejs';

/**
 * GET /api/old-videos/summary
 * Returns real-time metrics across all discovered, archived, and published Reels.
 */
export async function GET(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const summary = await OldVideosManagerService.getDashboardSummary();
    return NextResponse.json({ success: true, summary }, { headers: NO_STORE_HEADERS });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to get summary') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
