import { NextRequest, NextResponse } from 'next/server';
import { HistoricalBackfillService } from '@/server/services/historicalBackfillService';

export const runtime = 'nodejs';

/**
 * POST /api/sources/instagram/[id]/backfill/resume
 * Resumes paused historical backfill.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const ok = await HistoricalBackfillService.resumeBackfill(id);
    return NextResponse.json({
      success: ok,
      message: ok ? 'Historical backfill resumed.' : 'Source not found.',
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Resume failed' },
      { status: 500 }
    );
  }
}
