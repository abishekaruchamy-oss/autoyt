import { NextRequest, NextResponse } from 'next/server';
import { DriveShortsSchedulerService } from '@/server/queue/DriveShortsSchedulerService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { forceSlot?: boolean; mock?: boolean };
    const forceSlot = Boolean(body.forceSlot);
    const mock = Boolean(body.mock);

    const result = await DriveShortsSchedulerService.processSchedulerTick({
      forceSlot,
      mock,
      skipDriveSync: false,
    });

    return NextResponse.json({
      success: true,
      result,
    });
  } catch (error: any) {
    console.error('[API /api/drive-queue/tick] Error:', error);
    return NextResponse.json(
      { success: false, error: error.message || 'Failed to execute Drive Shorts scheduler tick' },
      { status: 500 }
    );
  }
}
