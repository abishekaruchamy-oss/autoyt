import { NextResponse } from 'next/server';
import { SequentialSchedulerService } from '@/server/queue/SequentialSchedulerService';
import { requireSchedulerApi } from '@/lib/auth';
import { NO_STORE_HEADERS } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const authError = requireSchedulerApi(req);
  if (authError) return authError;

  try {
    const body = (await req.json().catch(() => ({}))) as any;
    const isTest = process.env.NODE_ENV === 'test';
    const options = isTest ? body.options : undefined;
    const result = await SequentialSchedulerService.resumeBatch(body.batchId, options);
    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.error },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }
    return NextResponse.json(result, { headers: NO_STORE_HEADERS });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
