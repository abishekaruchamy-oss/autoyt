import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { BulkQueueService } from '@/server/queue/BulkQueueService';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as { rawUrlsText?: string };
    const rawUrlsText = typeof body.rawUrlsText === 'string' ? body.rawUrlsText : '';

    const validation = BulkQueueService.validateUrls(rawUrlsText);

    return NextResponse.json(
      {
        success: true,
        validation,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to validate Reel URLs.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
