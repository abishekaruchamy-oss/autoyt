import { NextRequest, NextResponse } from 'next/server';
import { requireApifyWebhookOrAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { NewReelMonitorService } from '@/server/services/newReelMonitorService';

export const runtime = 'nodejs';

/**
 * POST /api/webhooks/apify
 * Webhook receiver for Apify Actor run completions.
 * Idempotently ingests discovered Reels into master_reels.
 */
export async function POST(req: NextRequest) {
  const url = new URL(req.url);
  const sourceId = url.searchParams.get('sourceId') || undefined;
  const accountId = url.searchParams.get('accountId') || undefined;

  const authError = requireApifyWebhookOrAdminApi(req, sourceId, accountId);
  if (authError) return authError;

  try {
    let payload: any = {};
    try {
      payload = await req.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON webhook payload' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const outcome = await NewReelMonitorService.handleWebhookPayload(payload, {
      sourceId,
      accountId,
    });

    return NextResponse.json(outcome, {
      status: outcome.success ? 200 : 400,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Webhook processing failed') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
