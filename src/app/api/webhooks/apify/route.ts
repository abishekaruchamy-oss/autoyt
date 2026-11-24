import { NextRequest, NextResponse } from 'next/server';
import { NewReelMonitorService } from '@/server/services/newReelMonitorService';

export const runtime = 'nodejs';

/**
 * POST /api/webhooks/apify
 * Webhook receiver for Apify Actor run completions.
 * Idempotently ingests discovered Reels into master_reels.
 */
export async function POST(req: NextRequest) {
  try {
    const url = new URL(req.url);
    const sourceId = url.searchParams.get('sourceId') || undefined;
    const accountId = url.searchParams.get('accountId') || undefined;

    let payload: any = {};
    try {
      payload = await req.json();
    } catch {
      return NextResponse.json(
        { success: false, error: 'Invalid JSON webhook payload' },
        { status: 400 }
      );
    }

    const outcome = await NewReelMonitorService.handleWebhookPayload(payload, {
      sourceId,
      accountId,
    });

    return NextResponse.json(outcome, { status: outcome.success ? 200 : 400 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Webhook processing failed' },
      { status: 500 }
    );
  }
}
