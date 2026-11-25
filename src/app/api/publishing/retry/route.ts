import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { DriveFifoQueueService } from '@/server/queue/DriveFifoQueueService';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    let driveFileId: string | undefined;
    try {
      const body = (await request.json().catch(() => ({}))) as Record<string, any>;
      driveFileId = body?.drive_file_id || body?.driveFileId;
    } catch {}

    const result = await DriveFifoQueueService.retryFailedItem(driveFileId);
    return NextResponse.json(
      {
        success: result.success,
        message: result.message,
        retriedCount: result.retriedCount,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to retry publishing items.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
