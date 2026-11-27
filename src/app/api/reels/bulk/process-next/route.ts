import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, isProductionRuntime, sanitizeErrorMessage } from '@/lib/security';
import { BulkQueueService } from '@/server/queue/BulkQueueService';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as {
      sandbox?: boolean;
      mockStream?: boolean;
      force?: boolean;
    };
    const sandbox = Boolean(body?.sandbox);
    const mockStream = Boolean(body?.mockStream);
    const force = Boolean(body?.force);

    if (isProductionRuntime() && (sandbox || mockStream)) {
      return NextResponse.json(
        { success: false, error: 'Sandbox and mock stream bypasses are strictly forbidden in production.' },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    if (
      (process.env.DISABLE_AUTOMATIC_UPLOADS === 'true' ||
       process.env.PASSIVE_STAGING_MODE === 'true' ||
       process.env.ENVIRONMENT === 'staging') &&
      !sandbox
    ) {
      return NextResponse.json(
        { success: false, error: 'Passive staging mode: bulk queue live processing is disabled in staging.' },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    const result = await BulkQueueService.processNext({
      sandbox,
      mockStream,
      force,
    });

    return NextResponse.json(
      {
        success: true,
        ...result,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to process next queue item.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
