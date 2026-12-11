import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';
import { OldVideosManagerService } from '@/server/services/oldVideosManagerService';
import { Repository } from '@/server/db/repository';
import { MAX_APIFY_MONTHLY_BUDGET_USD } from '@/server/services/apifyService';

export const runtime = 'nodejs';

/**
 * GET /api/old-videos/summary
 * Returns real-time metrics across all discovered, archived, and published Reels.
 */
export async function GET(req: NextRequest) {
  const authError = requireAdminApi(req);
  if (authError) return authError;

  try {
    const [summary, publishingSchedule, apifyBudget] = await Promise.all([
      OldVideosManagerService.getDashboardSummary(),
      Repository.getPublishingScheduleSettings(),
      Repository.getApifyMonthlyBudgetSummary(),
    ]);
    return NextResponse.json(
      {
        success: true,
        summary,
        publishingSchedule: {
          dailyTarget: publishingSchedule.daily_target,
          slots: publishingSchedule.slots,
          timezone: publishingSchedule.timezone,
          isEnabled: publishingSchedule.is_enabled,
        },
        apifyBudget: {
          monthlySpentUsd: apifyBudget.monthlySpentUsd,
          hardMonthlyCeilingUsd: MAX_APIFY_MONTHLY_BUDGET_USD,
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (err: unknown) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(err, 'Failed to get summary') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
