import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { OldVideosManagerService } from '@/server/services/oldVideosManagerService';

export const runtime = 'nodejs';

/**
 * GET /api/old-videos/settings
 * Retrieves current Old Videos Manager settings.
 */
export async function GET(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const settings = await OldVideosManagerService.getSettings();
    return NextResponse.json({ success: true, settings }, { headers: NO_STORE_HEADERS });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to get settings') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * PATCH /api/old-videos/settings
 * Updates Old Videos Manager settings.
 */
export async function PATCH(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const body: any = await req.json();
    const ok = await OldVideosManagerService.updateSettings(body);
    return NextResponse.json(
      {
        success: ok,
        message: ok ? 'Settings updated successfully.' : 'Failed to update settings.',
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Settings update error') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
