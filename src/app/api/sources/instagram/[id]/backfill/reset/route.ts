import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { HistoricalBackfillService } from '@/server/services/historicalBackfillService';

export const runtime = 'nodejs';

/**
 * POST /api/sources/instagram/[id]/backfill/reset
 * Resets historical backfill cursor to start over.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    const ok = await HistoricalBackfillService.resetBackfill(id);
    return NextResponse.json(
      {
        success: ok,
        message: ok ? 'Historical backfill cursor reset.' : 'Source not found.',
      },
      { status: ok ? 200 : 404, headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Reset failed') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
