import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import {
  getGoogleOAuthHealthSummary,
  runGoogleOAuthDiagnostics,
} from '@/server/services/googleAuthService';

/**
 * GET /api/auth/google/diagnostics
 * Strictly read-only OAuth health metadata + 7-day Testing-mode expiration status.
 * Requires authenticated admin session/key and never exposes tokens or secrets.
 */
export async function GET(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const summary = await getGoogleOAuthHealthSummary();
    const isStaging =
      process.env.ENVIRONMENT === 'staging' ||
      process.env.PASSIVE_STAGING_MODE === 'true';

    return NextResponse.json(
      {
        success: true,
        readOnly: true,
        environment:
          process.env.ENVIRONMENT ||
          (process.env.NODE_ENV === 'production' ? 'production' : 'development'),
        isStaging,
        oauth_health: summary,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Failed to read Google OAuth diagnostics.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/auth/google/diagnostics
 * Runs a non-publishing OAuth refresh test and read-only connectivity verification
 * (`drive/v3/about` and/or `youtube/v3/channels?mine=true`).
 * Preserves existing refresh tokens and never creates, publishes, or retries videos.
 */
export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    let service: 'drive' | 'youtube' | 'all' = 'all';
    let forceRefresh = true;

    const rawText = await request.text();
    if (rawText.trim()) {
      const parsed = JSON.parse(rawText) as {
        service?: string;
        forceRefresh?: boolean;
      };
      if (parsed.service !== undefined) {
        if (
          parsed.service !== 'drive' &&
          parsed.service !== 'youtube' &&
          parsed.service !== 'all'
        ) {
          return NextResponse.json(
            {
              success: false,
              error: 'Invalid service parameter. Expected "drive", "youtube", or "all".',
            },
            { status: 400, headers: NO_STORE_HEADERS }
          );
        }
        service = parsed.service;
      }
      if (typeof parsed.forceRefresh === 'boolean') {
        forceRefresh = parsed.forceRefresh;
      }
    }

    const diagnostics = await runGoogleOAuthDiagnostics({
      service,
      forceRefresh,
    });

    return NextResponse.json(
      {
        success: diagnostics.ok,
        readOnly: true,
        checkedAt: diagnostics.checkedAt,
        oauth_health: diagnostics.summary,
        results: diagnostics.results,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    const safeMsg = sanitizeErrorMessage(error, 'OAuth diagnostics execution failed.');
    const status = /unexpected token|json/i.test(safeMsg) ? 400 : 500;
    return NextResponse.json(
      { success: false, error: safeMsg },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}
