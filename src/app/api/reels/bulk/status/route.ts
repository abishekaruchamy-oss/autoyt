import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { BulkQueueService } from '@/server/queue/BulkQueueService';

export async function GET(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const url = new URL(request.url);
    const batchId = url.searchParams.get('batchId') || undefined;

    const status = await BulkQueueService.getQueueStatus(batchId);

    return NextResponse.json(status, { headers: NO_STORE_HEADERS });
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to fetch bulk queue status.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
