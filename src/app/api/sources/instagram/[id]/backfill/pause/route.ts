import { NextRequest, NextResponse } from 'next/server';
import { HistoricalBackfillService } from '@/server/services/historicalBackfillService';

export const runtime = 'nodejs';

/**
 * POST /api/sources/instagram/[id]/backfill/pause
 * Pauses historical backfill.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const ok = await HistoricalBackfillService.pauseBackfill(id);
    return NextResponse.json({
      success: ok,
      message: ok ? 'Historical backfill paused.' : 'Source not found.',
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Pause failed' },
      { status: 500 }
    );
  }
}
