import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { ApifyMediaStreamingService } from '@/server/services/apifyMediaStreamingService';

export const runtime = 'nodejs';

/**
 * POST /api/reels/[shortcode]/recover
 * Recovers a fresh Meta CDN URL for an expired Reel via a single targeted Apify re-scrape.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ shortcode: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { shortcode } = await params;
    const reel = await Repository.getMasterReelByShortcode(shortcode);
    if (!reel) {
      return NextResponse.json(
        { success: false, error: 'Reel not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const source = reel.source_id ? await Repository.getInstagramSource(reel.source_id) : null;
    let account = reel.apify_account_id ? await Repository.getApifyAccount(reel.apify_account_id) : null;
    if (!account) {
      account = await Repository.getDefaultApifyAccount();
    }

    if (!source || !account) {
      return NextResponse.json(
        { success: false, error: 'Source or Apify account not configured for this Reel.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await ApifyMediaStreamingService.recoverFreshCdnUrl(shortcode, source, account);
    return NextResponse.json(result, {
      status: result.success ? 200 : 400,
      headers: NO_STORE_HEADERS,
    });
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Recovery failed') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
