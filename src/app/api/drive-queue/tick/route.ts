import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import {
  NO_STORE_HEADERS,
  evaluatePassiveSafetyPolicy,
  isProductionRuntime,
  sanitizeErrorMessage,
} from '@/lib/security';
import { DriveShortsSchedulerService } from '@/server/queue/DriveShortsSchedulerService';
import { AutomaticPipelineService } from '@/server/services/automaticPipelineService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const body = (await req.json().catch(() => ({}))) as { forceSlot?: boolean; mock?: boolean };
    const forceSlot = Boolean(body.forceSlot);
    const mock = Boolean(body.mock);

    if (isProductionRuntime() && (forceSlot || mock)) {
      return NextResponse.json(
        {
          success: false,
          error: 'forceSlot and mock bypass flags are strictly forbidden in production.',
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const safety = evaluatePassiveSafetyPolicy();
    if (safety.automaticUploadsRestricted && !mock) {
      return NextResponse.json(
        {
          success: false,
          error: safety.reason,
        },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const [result, pipelineTick] = await Promise.all([
      DriveShortsSchedulerService.processSchedulerTick({
        forceSlot,
        mock,
        skipDriveSync: false,
      }),
      AutomaticPipelineService.processScheduledTick({
        ignoreScheduleGateForApprovedManualTest: forceSlot && !isProductionRuntime(),
      }),
    ]);

    return NextResponse.json(
      {
        success: true,
        result,
        pipelineTick,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error: unknown) {
    console.error('[API /api/drive-queue/tick] Error:', error);
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to execute Drive Shorts scheduler tick') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
