import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { InstagramBackfillService } from '@/server/backfill/InstagramBackfillService';

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { id } = await params;
    if (!id) {
      return NextResponse.json(
        { success: false, error: 'Profile ID is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const body = (await request.json().catch(() => ({}))) as any;
    const { manifestJson, manifestUrl, candidates } = body;

    if (!manifestJson && !manifestUrl && (!candidates || !candidates.length)) {
      return NextResponse.json(
        {
          success: false,
          error: 'An authorized manifest (manifestJson, manifestUrl, or candidates list) is required.',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await InstagramBackfillService.attachManifest(id, {
      manifestJson,
      manifestUrl,
      candidates,
    });

    if (!result.success) {
      return NextResponse.json(
        {
          success: false,
          error: result.error || 'Failed to attach manifest to profile.',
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
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Unexpected error attaching manifest to profile.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
