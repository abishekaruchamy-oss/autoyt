import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { HistoricalBackfillService } from '@/server/services/historicalBackfillService';

export const runtime = 'nodejs';

/**
 * POST /api/sources/instagram/[id]/backfill/poll
 * Lightweight poll endpoint: checks Apify run status, returning RUNNING quickly or
 * ingesting dataset items once SUCCEEDED and returning COMPLETED.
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

    const result = await HistoricalBackfillService.pollBackfillRun(id, {
      runId: typeof body?.runId === 'string' ? body.runId : undefined,
    });

    return NextResponse.json(result, {
      status: result.success || result.status === 'RUNNING' ? 200 : 400,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to poll historical backfill run') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
