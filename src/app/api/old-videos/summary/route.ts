import { NextRequest, NextResponse } from 'next/server';
import { OldVideosManagerService } from '@/server/services/oldVideosManagerService';

export const runtime = 'nodejs';

/**
 * GET /api/old-videos/summary
 * Returns real-time metrics across all discovered, archived, and published Reels.
 */
export async function GET() {
  try {
    const summary = await OldVideosManagerService.getDashboardSummary();
    return NextResponse.json({ success: true, summary });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Failed to get summary' },
      { status: 500 }
    );
  }
}
