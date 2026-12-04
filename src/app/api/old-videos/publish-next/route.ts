import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import {
  NO_STORE_HEADERS,
  evaluatePassiveSafetyPolicy,
  isProductionRuntime,
  sanitizeErrorMessage,
} from '@/lib/security';
import { OldVideosManagerService } from '@/server/services/oldVideosManagerService';

export const runtime = 'nodejs';

/**
 * POST /api/old-videos/publish-next
 * Manually or automatically dispatches the next eligible video to the shared publishing pipeline.
 */
export async function POST(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    let body: any = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    if (isProductionRuntime() && body.mock) {
      return NextResponse.json(
        { success: false, error: 'Mock publishing bypass is strictly forbidden in production.' },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const safety = evaluatePassiveSafetyPolicy();
    if ((safety.automaticUploadsRestricted || process.env.ENVIRONMENT === 'staging') && !body.mock) {
      return NextResponse.json(
        { success: false, error: safety.reason },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const result = await OldVideosManagerService.publishNextVideo({
      mock: body.mock,
      mockVideoId: body.mockVideoId,
    });

    return NextResponse.json(result, {
      status: result.success ? 200 : 400,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Publishing dispatch failed') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
