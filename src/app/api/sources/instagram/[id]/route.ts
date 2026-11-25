import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { InstagramSourceService } from '@/server/services/instagramSourceService';

export const runtime = 'nodejs';

/**
 * PATCH /api/sources/instagram/[id]
 * Updates source configuration (batch size, frequency, active status, assigned account).
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    const body: any = await req.json();
    const source = await Repository.getInstagramSource(id);
    if (!source) {
      return NextResponse.json(
        { success: false, error: 'Instagram source not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const updates: any = {};
    if (body.monitoringFrequencyHours !== undefined) {
      updates.monitoring_frequency_hours = Number(body.monitoringFrequencyHours);
    }
    if (body.maxBatchSize !== undefined) {
      updates.max_batch_size = Number(body.maxBatchSize);
    }
    if (body.isMonitoringEnabled !== undefined) {
      updates.is_monitoring_enabled = Boolean(body.isMonitoringEnabled);
    }
    if (body.assignedApifyAccountId !== undefined) {
      updates.assigned_apify_account_id = body.assignedApifyAccountId || null;
    }
    if (body.scraperActorId !== undefined) {
      updates.scraper_actor_id = body.scraperActorId;
    }

    await InstagramSourceService.updateSource(id, updates);
    return NextResponse.json(
      {
        success: true,
        message: 'Source settings updated successfully.',
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to update source') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

/**
 * DELETE /api/sources/instagram/[id]
 * Removes a configured Instagram source.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const { id } = await params;
    const source = await Repository.getInstagramSource(id);
    if (!source) {
      return NextResponse.json(
        { success: false, error: 'Instagram source not found.' },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    await InstagramSourceService.deleteSource(id);
    return NextResponse.json(
      {
        success: true,
        message: `Source @${source.username} deleted.`,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to delete source') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
