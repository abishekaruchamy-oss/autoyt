import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { HistoricalBackfillService } from '@/server/services/historicalBackfillService';

export const runtime = 'nodejs';

/**
 * GET /api/sources/instagram/[id]/backfill
 * Without ?runId: returns cursor status (recovering stale RUNNING states automatically).
 * With ?runId=...: polls Apify run status and completes ingestion once SUCCEEDED.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    const runId = req.nextUrl.searchParams.get('runId')?.trim();

    if (runId) {
      const poll = await HistoricalBackfillService.pollBackfillRun(id, { runId });
      return NextResponse.json(poll, {
        status: poll.success || poll.status === 'RUNNING' ? 200 : 400,
        headers: NO_STORE_HEADERS,
      });
    }

    const cursor = await HistoricalBackfillService.getCursorWithRecovery(id);
    return NextResponse.json({ success: true, cursor }, { headers: NO_STORE_HEADERS });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to retrieve backfill cursor') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/sources/instagram/[id]/backfill
 * Worker-safe async starter: launches Apify actor run (or reuses active run) and returns
 * immediately (< 3s) with `{ status: 'STARTED', runId }` so clients poll cleanly.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    let body: any = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const { batchSize, maxCostLimitUsd, untilDate } = body;

    const result = await HistoricalBackfillService.startBackfillBatch(id, {
      batchSize: batchSize ? Number(batchSize) : undefined,
      maxCostLimitUsd: maxCostLimitUsd ? Number(maxCostLimitUsd) : undefined,
      untilDate,
    });

    return NextResponse.json(result, {
      status: result.success ? 200 : 400,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to start historical backfill batch') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
