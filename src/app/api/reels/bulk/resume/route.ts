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

    const resumed = await BulkQueueService.resumeQueue(batchId);

    return NextResponse.json(
      {
        success: true,
        resumed,
        message: 'Bulk Reel queue resumed. Processing will continue sequentially.',
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to resume queue.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
