import { NextResponse } from 'next/server';
import { SequentialSchedulerService } from '@/server/queue/SequentialSchedulerService';
import { AutomaticPipelineService } from '@/server/services/automaticPipelineService';
import { requireSchedulerApi } from '@/lib/auth';
import { NO_STORE_HEADERS, evaluatePassiveSafetyPolicy } from '@/lib/security';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const authError = requireSchedulerApi(req);
  if (authError) return authError;

  const safety = evaluatePassiveSafetyPolicy();
  if (safety.automaticUploadsRestricted || safety.scheduledPollingDisabled) {
    return NextResponse.json(
      { success: false, error: safety.reason },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const body = (await req.json().catch(() => ({}))) as any;
    // In production/staging, never allow callers to bypass next_execution_at with custom nowMs
    const isTest = process.env.NODE_ENV === 'test';
    const options = isTest ? body.options : undefined;

    const [result, pipelineTick] = await Promise.all([
      SequentialSchedulerService.processBatchTick(body.batchId, options),
      AutomaticPipelineService.processScheduledTick(options),
    ]);
    return NextResponse.json({ ...result, pipelineTick }, { headers: NO_STORE_HEADERS });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function GET(req: Request) {
  const authError = requireSchedulerApi(req);
  if (authError) return authError;

  const safety = evaluatePassiveSafetyPolicy();
  if (safety.automaticUploadsRestricted || safety.scheduledPollingDisabled) {
    return NextResponse.json(
      { success: false, error: safety.reason },
      { status: 403, headers: NO_STORE_HEADERS }
    );
  }

  try {
    const url = new URL(req.url);
    const batchId = url.searchParams.get('batchId') || undefined;
    const result = await SequentialSchedulerService.processBatchTick(batchId);
    return NextResponse.json(result, { headers: NO_STORE_HEADERS });
  } catch (err) {
    return NextResponse.json(
      { success: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
