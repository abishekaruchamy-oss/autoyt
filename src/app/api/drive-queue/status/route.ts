import { NextResponse } from 'next/server';
import { DriveShortsSchedulerService } from '@/server/queue/DriveShortsSchedulerService';
import { DriveFifoQueueService } from '@/server/queue/DriveFifoQueueService';
import { Repository } from '@/server/db/repository';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET() {
  try {
    const nowMs = Date.now();
    const schedulerStatus = await DriveShortsSchedulerService.getSchedulerStatus(nowMs);
    const queueStats = await DriveFifoQueueService.getQueueStats();
    const rawQueue = await DriveFifoQueueService.getQueue();

    // Attach AI metadata if present
    const queueWithMetadata = await Promise.all(
      rawQueue.map(async (item) => {
        const aiMeta = await Repository.getVideoAiMetadata(item.drive_file_id);
        return {
          ...item,
          ai_metadata: aiMeta
            ? {
                title: aiMeta.title,
                caption: aiMeta.caption,
                ai_model: aiMeta.ai_model,
                status: aiMeta.generation_status,
              }
            : null,
        };
      })
    );

    const recentUploads = await Repository.getDriveUploadRecords(schedulerStatus.istDate);

    return NextResponse.json({
      success: true,
      scheduler: schedulerStatus,
      queueStats,
      queue: queueWithMetadata,
      recentUploads,
    });
  } catch (error: any) {
    console.error('[API /api/drive-queue/status] Error:', error);
    return NextResponse.json(
      {
        success: false,
        error: error.message || 'Failed to retrieve Drive Shorts queue status',
      },
      { status: 500 }
    );
  }
}
