import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { BulkQueueService } from '@/server/queue/BulkQueueService';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as { batchId?: string };
    const batchId = typeof body.batchId === 'string' ? body.batchId : undefined;

    const result = await BulkQueueService.clearPending(batchId);

    return NextResponse.json(
      {
        success: true,
        clearedCount: result.clearedCount,
        message: `Cancelled ${result.clearedCount} pending items in the queue.`,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to clear pending queue items.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
