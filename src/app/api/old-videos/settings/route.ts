import { NextRequest, NextResponse } from 'next/server';
import { OldVideosManagerService } from '@/server/services/oldVideosManagerService';

export const runtime = 'nodejs';

/**
 * GET /api/old-videos/settings
 * Retrieves current Old Videos Manager settings.
 */
export async function GET() {
  try {
    const settings = await OldVideosManagerService.getSettings();
    return NextResponse.json({ success: true, settings });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to get settings' },
      { status: 500 }
    );
  }
}

/**
 * PATCH /api/old-videos/settings
 * Updates Old Videos Manager settings.
 */
export async function PATCH(req: NextRequest) {
  try {
    const body: any = await req.json();
    const ok = await OldVideosManagerService.updateSettings(body);
    return NextResponse.json({
      success: ok,
      message: ok ? 'Settings updated successfully.' : 'Failed to update settings.',
    });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Settings update error' },
      { status: 500 }
    );
  }
}
