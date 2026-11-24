import { NextRequest, NextResponse } from 'next/server';
import { HistoricalBackfillService } from '@/server/services/historicalBackfillService';

export const runtime = 'nodejs';

/**
 * GET /api/sources/instagram/[id]/backfill
 * Returns the current historical backfill cursor status, counts, and cost telemetry.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const cursor = await HistoricalBackfillService.getOrCreateCursor(id);
    return NextResponse.json({ success: true, cursor });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to retrieve backfill cursor' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/sources/instagram/[id]/backfill
 * Executes a historical backfill batch for the specified Instagram source.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    let body: any = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const { batchSize, maxCostLimitUsd, untilDate } = body;

    const result = await HistoricalBackfillService.executeBackfillBatch(id, {
      batchSize: batchSize ? Number(batchSize) : undefined,
      maxCostLimitUsd: maxCostLimitUsd ? Number(maxCostLimitUsd) : undefined,
      untilDate,
    });

    return NextResponse.json(result, { status: result.success ? 200 : 400 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Backfill batch execution failed' },
      { status: 500 }
    );
  }
}
