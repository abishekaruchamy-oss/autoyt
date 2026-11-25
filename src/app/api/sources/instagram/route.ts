import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { InstagramSourceService } from '@/server/services/instagramSourceService';

export const runtime = 'nodejs';

/**
 * GET /api/sources/instagram
 * Lists all configured Instagram sources.
 */
export async function GET(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const sources = await InstagramSourceService.listSources();
    return NextResponse.json({ success: true, sources }, { headers: NO_STORE_HEADERS });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to list Instagram sources') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/sources/instagram
 * Configures a new monitored Instagram profile source.
 */
export async function POST(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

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
        { status: 400, headers: NO_STORE_HEADERS }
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

    return NextResponse.json(
      {
        success: true,
        message: `Source @${source.username} configured successfully.`,
        source,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to create source') },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
