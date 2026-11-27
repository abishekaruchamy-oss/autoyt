import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, isProductionRuntime, sanitizeErrorMessage } from '@/lib/security';
import { BulkQueueService } from '@/server/queue/BulkQueueService';
import { BulkSubmissionPayload } from '@/types';

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as BulkSubmissionPayload & {
      sandbox?: boolean;
    };

    const { rawUrlsText, batchName, confirmedRights, sandbox } = body;

    if (isProductionRuntime() && sandbox) {
      return NextResponse.json(
        { success: false, error: 'Sandbox bypass is strictly forbidden in production.' },
        { status: 403, headers: NO_STORE_HEADERS }
      );
    }

    if (!rawUrlsText || typeof rawUrlsText !== 'string') {
      return NextResponse.json(
        { success: false, error: 'Reel URLs input is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await BulkQueueService.submitBatch(
      {
        rawUrlsText,
        batchName,
        confirmedRights,
      },
      { sandbox: Boolean(sandbox) }
    );

    if (!result.success) {
      return NextResponse.json(
        {
          success: false,
          error: result.error,
          validation: result.validation,
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      {
        success: true,
        message: `Successfully queued ${result.items?.length ?? 0} Reels for sequential processing.`,
        batch: result.batch,
        items: result.items,
        validation: result.validation,
      },
      { status: 201, headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to submit bulk Reel queue.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
