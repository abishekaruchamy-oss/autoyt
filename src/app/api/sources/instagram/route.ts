import { NextRequest, NextResponse } from 'next/server';
import { InstagramSourceService } from '@/server/services/instagramSourceService';

export const runtime = 'nodejs';

/**
 * GET /api/sources/instagram
 * Lists all configured Instagram sources.
 */
export async function GET() {
  try {
    const sources = await InstagramSourceService.listSources();
    return NextResponse.json({ success: true, sources });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to list Instagram sources' },
      { status: 500 }
    );
  }
}

/**
 * POST /api/sources/instagram
 * Configures a new monitored Instagram profile source.
 */
export async function POST(req: NextRequest) {
  try {
    const body: any = await req.json();
    const {
      profileUrlOrUsername,
      assignedApifyAccountId,
      scraperActorId,
      scraperTaskId,
      monitoringFrequencyHours,
      maxBatchSize,
    } = body;

    if (!profileUrlOrUsername) {
      return NextResponse.json(
        { success: false, error: 'profileUrlOrUsername is required' },
        { status: 400 }
      );
    }

    const source = await InstagramSourceService.createSource({
      profileUrlOrUsername,
      assignedApifyAccountId,
      scraperActorId,
      scraperTaskId,
      monitoringFrequencyHours: Number(monitoringFrequencyHours) || 6,
      maxBatchSize: Number(maxBatchSize) || 100,
    });

    return NextResponse.json({
      success: true,
      message: `Source @${source.username} configured successfully.`,
      source,
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to create source' },
      { status: 400 }
    );
  }
}
