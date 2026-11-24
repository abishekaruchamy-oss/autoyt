import { NextRequest, NextResponse } from 'next/server';
import { NewReelMonitorService } from '@/server/services/newReelMonitorService';

export const runtime = 'nodejs';

/**
 * POST /api/sources/instagram/[id]/trigger
 * Manually triggers an immediate scrape run for the specified source.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const url = new URL(req.url);
    const origin = url.origin;

    const result = await NewReelMonitorService.triggerMonitoringRun(id, {
      webhookBaseUrl: origin,
    });

    if (result.success) {
      return NextResponse.json({
        success: true,
        message: `Scrape run initiated successfully (Run ID: ${result.runId}).`,
        runId: result.runId,
      });
    } else {
      return NextResponse.json(
        { success: false, error: result.error || 'Failed to trigger run' },
        { status: 400 }
      );
    }
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Trigger error' },
      { status: 500 }
    );
  }
}
