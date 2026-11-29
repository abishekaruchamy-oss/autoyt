import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { DriveFifoQueueService } from '@/server/queue/DriveFifoQueueService';
import { Repository } from '@/server/db/repository';
import { getValidDriveAccessToken } from '@/server/services/googleAuthService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const body = (await req.json().catch(() => ({}))) as { folderId?: string; accessToken?: string };
    const settings = await Repository.getAutomationSettings();
    const folderId = body.folderId || settings.drive_folder_id;

    let accessToken = body.accessToken;
    if (!accessToken) {
      accessToken = (await getValidDriveAccessToken()) || undefined;
    }

    if (!folderId) {
      return NextResponse.json(
        { success: false, error: 'No Google Drive folder ID configured' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    if (!accessToken) {
      return NextResponse.json(
        {
          success: false,
          error: 'Google Drive is not connected or access token is unavailable. Connect Google Drive in Settings.',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await DriveFifoQueueService.syncDriveFolderToQueue(folderId, accessToken, {
      reconcileMissingPending: true,
    });

    return NextResponse.json(
      {
        success: true,
        result,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error: unknown) {
    console.error('[API /api/drive-queue/sync] Error:', error);
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to sync Google Drive folder') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
