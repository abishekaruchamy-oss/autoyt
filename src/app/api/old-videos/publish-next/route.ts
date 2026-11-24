import { NextRequest, NextResponse } from 'next/server';
import { OldVideosManagerService } from '@/server/services/oldVideosManagerService';

export const runtime = 'nodejs';

/**
 * POST /api/old-videos/publish-next
 * Manually or automatically dispatches the next eligible video to the shared publishing pipeline.
 */
export async function POST(req: NextRequest) {
  try {
    let body: any = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const result = await OldVideosManagerService.publishNextVideo({
      mock: body.mock,
      mockVideoId: body.mockVideoId,
    });

    return NextResponse.json(result, { status: result.success ? 200 : 400 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err.message || 'Publishing dispatch failed' },
      { status: 500 }
    );
  }
}
