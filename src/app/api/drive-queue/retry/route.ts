import { NextRequest, NextResponse } from 'next/server';
import { Repository } from '@/server/db/repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json().catch(() => ({}))) as { driveFileId?: string };
    const { driveFileId } = body;

    if (!driveFileId || typeof driveFileId !== 'string') {
      return NextResponse.json(
        { success: false, error: 'driveFileId is required' },
        { status: 400 }
      );
    }

    const all = await Repository.getDriveQueueItems();
    const item = all.find((i) => i.drive_file_id === driveFileId);

    if (!item) {
      return NextResponse.json(
        { success: false, error: `Queue item with driveFileId ${driveFileId} not found` },
        { status: 404 }
      );
    }

    // Reset status to PENDING and clear error details
    item.queue_status = 'PENDING';
    item.error_details = null;
    item.retry_count = 0;
    item.lease_token = null;
    item.lease_expires_at = null;
    item.updated_at = new Date().toISOString();

    const d1 = Repository.isD1Active();
    if (d1) {
      // In D1, we can perform direct update
      const db = (Repository as any).getD1Database ? (Repository as any).getD1Database() : null;
      if (db) {
        await db
          .prepare(`
            UPDATE drive_video_queue
            SET queue_status = 'PENDING',
                error_details = NULL,
                retry_count = 0,
                lease_token = NULL,
                lease_expires_at = NULL,
                updated_at = ?
            WHERE drive_file_id = ?
          `)
          .bind(item.updated_at, driveFileId)
          .run();
      }
    }

    return NextResponse.json({
      success: true,
      message: `Queue item ${driveFileId} reset to PENDING.`,
      item,
    });
  } catch (error: any) {
    console.error('[API /api/drive-queue/retry] Error:', error);
    return NextResponse.json(
      { success: false, error: error.message || 'Failed to retry queue item' },
      { status: 500 }
    );
  }
}
