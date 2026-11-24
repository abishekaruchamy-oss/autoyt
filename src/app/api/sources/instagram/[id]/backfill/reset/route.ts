import { NextRequest, NextResponse } from 'next/server';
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
  try {
    const { id } = await params;
    const ok = await HistoricalBackfillService.resetBackfill(id);
    return NextResponse.json({
      success: ok,
      message: ok ? 'Historical backfill cursor reset.' : 'Source not found.',
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Reset failed' },
      { status: 500 }
    );
  }
}
