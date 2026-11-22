import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { GoogleDriveService } from '@/server/services/googleDriveService';
import { getValidDriveAccessToken, getValidAccessToken } from '@/server/services/googleAuthService';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as any;
    const folderId = (body?.folderId || '').trim();

    if (!folderId) {
      return NextResponse.json(
        { success: false, error: 'Google Drive folderId is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    let accessToken: string;
    try {
      accessToken = await getValidDriveAccessToken();
    } catch {
      accessToken = await getValidAccessToken();
    }

    const files = await GoogleDriveService.listFolderVideos(folderId, accessToken);

    return NextResponse.json(
      {
        success: true,
        folderId,
        count: files.length,
        files,
      },
      { status: 200, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Failed to list Google Drive videos.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
