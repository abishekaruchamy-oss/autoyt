import { NextResponse } from 'next/server';
import { SequentialSchedulerService } from '@/server/queue/SequentialSchedulerService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(req: Request) {
  try {
    const url = new URL(req.url);
    const batchId = url.searchParams.get('batchId') || undefined;
    const result = await SequentialSchedulerService.getBatchProgress(batchId);
    return NextResponse.json(result);
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500 }
    );
  }
}
