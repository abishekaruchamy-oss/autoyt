import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';

/**
 * Ingestion-only recovery endpoint for monitored Instagram profiles.
 * Strictly isolated from YouTube publishing controls and never enables automation or publishing schedules.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { id } = await context.params;
    const body = (await request.json().catch(() => ({}))) as {
      action?: 'LINK_APIFY_SOURCE' | 'MARK_PUBLIC' | 'RECHECK_INGESTION';
      confirmedPublicPrivacy?: boolean;
      assignedApifyAccountId?: string;
      monitoringFrequencyHours?: number;
      enableMonitoring?: boolean;
    };

    const action = body.action || 'LINK_APIFY_SOURCE';
    const existing = await Repository.getMonitoredProfileById(id);
    if (!existing) {
      return NextResponse.json(
        { success: false, error: 'Monitored profile not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    if (action === 'MARK_PUBLIC') {
      const updated = await Repository.updateMonitoredProfile(id, {
        account_privacy: 'PUBLIC',
        privacy_source: 'OPERATOR_CONFIRMED',
      });
      return NextResponse.json(
        {
          success: true,
          action,
          message: `Recorded @${existing.username} as operator-confirmed PUBLIC without altering publishing locks.`,
          profile: updated,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    if (action === 'RECHECK_INGESTION') {
      if (
        process.env.DISABLE_SCHEDULED_POLLING === 'true' ||
        process.env.PASSIVE_STAGING_MODE === 'true' ||
        process.env.ENVIRONMENT === 'staging'
      ) {
        return NextResponse.json(
          {
            success: false,
            error:
              'Passive staging mode: live external Instagram probing is disabled. Link to Apify source instead without triggering live scraping.',
          },
          { status: 403, headers: NO_STORE_HEADERS }
        );
      }
      const checked = await Repository.checkProfileNow(id);
      return NextResponse.json(
        {
          success: true,
          action,
          message: `Ingestion-only check completed for @${existing.username}: ${checked?.provider_access_status || checked?.status}`,
          profile: checked,
        },
        { headers: NO_STORE_HEADERS }
      );
    }

    // Default: LINK_APIFY_SOURCE (never triggers scraping just by registering)
    const linked = await Repository.ensureInstagramSourceForProfile(id, {
      confirmedPublicPrivacy: body.confirmedPublicPrivacy,
      assignedApifyAccountId: body.assignedApifyAccountId,
      monitoringFrequencyHours: body.monitoringFrequencyHours,
      enableMonitoring: Boolean(body.enableMonitoring),
    });

    return NextResponse.json(
      {
        success: true,
        action: 'LINK_APIFY_SOURCE',
        created: linked.created,
        message: linked.created
          ? `Linked @${linked.profile.username} to Apify-backed source (${linked.source.id}) with scraping paused.`
          : `Synchronized @${linked.profile.username} with existing Apify source (${linked.source.id}).`,
        profile: linked.profile,
        source: linked.source,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to recover ingestion profile.') },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
