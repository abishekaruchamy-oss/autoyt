import { NextResponse } from 'next/server';
import { SequentialSchedulerService } from '@/server/queue/SequentialSchedulerService';
import { requireSchedulerApi } from '@/lib/auth';
import { NO_STORE_HEADERS } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  const authError = requireSchedulerApi(req);
  if (authError) return authError;

  try {
    const url = new URL(req.url);
    const batchId = url.searchParams.get('batchId') || undefined;
    const result = await SequentialSchedulerService.getBatchProgress(batchId);
    return NextResponse.json(result, { headers: NO_STORE_HEADERS });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
