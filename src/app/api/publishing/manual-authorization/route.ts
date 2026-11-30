import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * GET /api/publishing/manual-authorization
 * Returns the independent server-enforced Manual Immediate Publishing (Publish Now)
 * authorization state alongside automated poller & schedule switches.
 */
export async function GET(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const [automation, schedule] = await Promise.all([
      Repository.getAutomationSettings(),
      Repository.getPublishingScheduleSettings(),
    ]);

    return NextResponse.json(
      {
        success: true,
        manual_publish_enabled: Boolean(automation.manual_publish_enabled),
        updated_at: automation.manual_publish_updated_at ?? null,
        automated_publishing_enabled: Boolean(automation.is_enabled),
        scheduled_publishing_enabled: Boolean(schedule.is_enabled),
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(
          error,
          'Failed to fetch manual publishing authorization state.'
        ),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * POST /api/publishing/manual-authorization
 * Independently enables or locks Manual Immediate Publishing (Publish Now).
 * Never modifies `automation_settings.is_enabled` or `publishing_schedule_settings.is_enabled`.
 */
export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json().catch(() => ({}))) as {
      enabled?: unknown;
      reason?: string;
    };

    if (typeof body.enabled !== 'boolean') {
      return NextResponse.json(
        {
          success: false,
          error: 'Explicit boolean field "enabled" (true or false) is required.',
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await Repository.setManualPublishingAuthorization(body.enabled, {
      reason: typeof body.reason === 'string' ? body.reason : undefined,
    });

    return NextResponse.json(
      {
        success: true,
        manual_publish_enabled: result.enabled,
        previous_enabled: result.previousEnabled,
        updated_at: result.updatedAt,
        automated_publishing_enabled: result.automatedPublishingEnabled,
        scheduled_publishing_enabled: result.scheduledPublishingEnabled,
        message: result.enabled
          ? 'Manual Immediate Publishing (Publish Now) is now AUTHORIZED. Automated and scheduled publishing switches remain untouched.'
          : 'Manual Immediate Publishing (Publish Now) is now LOCKED (OFF). All Publish Now requests are blocked on the server.',
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(
          error,
          'Failed to update manual publishing authorization.'
        ),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
