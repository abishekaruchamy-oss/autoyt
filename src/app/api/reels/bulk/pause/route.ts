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

    const paused = await BulkQueueService.pauseQueue(batchId);

    return NextResponse.json(
      {
        success: true,
        paused,
        message: 'Bulk Reel queue paused. Active jobs will finish, but no new items will start.',
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to pause queue.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
