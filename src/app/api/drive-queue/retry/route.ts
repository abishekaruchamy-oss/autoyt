import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { DriveFifoQueueService } from '@/server/queue/DriveFifoQueueService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const body = (await req.json().catch(() => ({}))) as { driveFileId?: string };
    const { driveFileId } = body;

    if (driveFileId !== undefined && (typeof driveFileId !== 'string' || !driveFileId.trim())) {
      return NextResponse.json(
        { success: false, error: 'driveFileId must be a non-empty string when provided.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const cleanDriveFileId = typeof driveFileId === 'string' ? driveFileId.trim() : undefined;
    const result = await DriveFifoQueueService.retryFailedItem(cleanDriveFileId);

    if (!result.success && cleanDriveFileId) {
      return NextResponse.json(
        {
          success: false,
          error: result.message || `Queue item ${cleanDriveFileId} not found in FAILED state.`,
        },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: result.message,
        retriedCount: result.retriedCount,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error: unknown) {
    console.error('[API /api/drive-queue/retry] Error:', error);
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to retry queue item') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
