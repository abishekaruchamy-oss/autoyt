import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { InstagramBackfillService } from '@/server/backfill/InstagramBackfillService';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as any;
    const {
      profileUrl,
      confirmedRights,
      authorizationText,
      operatorIdentity,
      manifestJson,
      manifestUrl,
      candidates,
      directVideoUrl,
      driveFolderId,
      driveFileIds,
      exportJson,
      exportUrl,
      sourceSelectionStrategy,
    } = body;

    if (!profileUrl || typeof profileUrl !== 'string') {
      return NextResponse.json(
        { success: false, error: 'A valid Instagram profile URL is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await InstagramBackfillService.submitProfile({
      profileUrl,
      confirmedRights: Boolean(confirmedRights),
      rightsEvidence: typeof body.rightsEvidence === 'string' ? body.rightsEvidence : undefined,
      authorizationText,
      operatorIdentity,
      manifestJson,
      manifestUrl,
      candidates,
      directVideoUrl,
      driveFolderId,
      driveFileIds,
      exportJson,
      exportUrl,
      sourceSelectionStrategy,
    });

    if (!result.success) {
      return NextResponse.json(
        {
          success: false,
          error: result.error || 'Failed to submit profile for backfill.',
          profile: result.profile,
          discoveryResult: result.discoveryResult,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        profile: result.profile,
        inventoryCount: result.inventoryCount,
        discoveryResult: result.discoveryResult,
      },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Unexpected error processing backfill profile submission.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
