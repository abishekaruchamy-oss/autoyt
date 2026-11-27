/**
 * tests/drive-to-youtube-e2e-simulation.test.ts
 *
 * AutoShorts Master Autonomous Directive: End-to-End 7-Video Staging Simulation
 *
 * Scenario:
 * - Google Drive folder contains 7 staged video files created over several days.
 * - Simulates 4 consecutive IST calendar days at 2 Shorts/day (12:00 & 18:30 IST, 6h interval):
 *   Day 1 (2027-02-10): Video 1 (12:00), Video 2 (18:30) -> DAILY_CAP_REACHED at 22:00
 *   Day 2 (2027-02-11): Quota resets at 00:00 IST -> Video 3 (12:00), Video 4 (18:30)
 *   Day 3 (2027-02-12): Video 5 (12:00), Video 6 (18:30)
 *   Day 4 (2027-02-13): Video 7 (12:00) -> QUEUE_EMPTY at 18:30
 */

import assert from 'node:assert';
import {
  DriveShortsSchedulerService,
  PUBLISHING_SLOTS_IST,
  MAX_DAILY_UPLOADS,
} from '../src/server/queue/DriveShortsSchedulerService';
import { DriveFifoQueueService } from '../src/server/queue/DriveFifoQueueService';
import { Repository } from '../src/server/db/repository';
import { DriveQueueItem } from '../src/types';

function istToUtcMs(istDateStr: string, istTimeStr: string): number {
  const [year, month, day] = istDateStr.split('-').map(Number);
  const [hour, min] = istTimeStr.split(':').map(Number);
  const utcDate = new Date(Date.UTC(year, month - 1, day, hour, min, 0, 0));
  return utcDate.getTime() - (5 * 60 + 30) * 60 * 1000;
}

async function run7VideoSimulation() {
  console.log('\n================================================================');
  console.log('🚀 AUTOSHORTS: END-TO-END 7-VIDEO 4-DAY STAGING SIMULATION');
  console.log('================================================================\n');

  Repository.resetDemo();
  assert.strictEqual(MAX_DAILY_UPLOADS, 2);
  assert.deepStrictEqual(PUBLISHING_SLOTS_IST, ['12:00', '18:30']);

  await Repository.updatePublishingScheduleSettings({
    is_enabled: true,
    daily_target: 2,
    timezone: 'Asia/Kolkata',
    slots: ['12:00', '18:30'],
    min_interval_hours: 6.0,
    weekly_target: 14,
  });

  const stagedVideos: DriveQueueItem[] = [
    {
      id: 'dq-sim-001',
      drive_file_id: 'drive-file-001',
      drive_filename: '01_ancient_pyramids_mystery.mp4',
      drive_created_time: '2026-11-20T08:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 12582912,
      position: 1,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: '2026-11-23T20:00:00.000Z',
      created_at: '2026-11-23T20:00:00.000Z',
      updated_at: '2026-11-23T20:00:00.000Z',
    },
    {
      id: 'dq-sim-002',
      drive_file_id: 'drive-file-002',
      drive_filename: '02_deep_ocean_bioluminescence.mp4',
      drive_created_time: '2026-11-20T12:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 15728640,
      position: 2,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: '2026-11-23T20:00:00.000Z',
      created_at: '2026-11-23T20:00:00.000Z',
      updated_at: '2026-11-23T20:00:00.000Z',
    },
    {
      id: 'dq-sim-003',
      drive_file_id: 'drive-file-003',
      drive_filename: '03_lightning_striking_volcano.mp4',
      drive_created_time: '2026-11-21T08:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 18874368,
      position: 3,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: '2026-11-23T20:00:00.000Z',
      created_at: '2026-11-23T20:00:00.000Z',
      updated_at: '2026-11-23T20:00:00.000Z',
    },
    {
      id: 'dq-sim-004',
      drive_file_id: 'drive-file-004',
      drive_filename: '04_ants_forming_living_bridge.mp4',
      drive_created_time: '2026-11-21T15:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 11534336,
      position: 4,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: '2026-11-23T20:00:00.000Z',
      created_at: '2026-11-23T20:00:00.000Z',
      updated_at: '2026-11-23T20:00:00.000Z',
    },
    {
      id: 'dq-sim-005',
      drive_file_id: 'drive-file-005',
      drive_filename: '05_honey_never_spoils_facts.mp4',
      drive_created_time: '2026-11-22T09:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 9437184,
      position: 5,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: '2026-11-23T20:00:00.000Z',
      created_at: '2026-11-23T20:00:00.000Z',
      updated_at: '2026-11-23T20:00:00.000Z',
    },
    {
      id: 'dq-sim-006',
      drive_file_id: 'drive-file-006',
      drive_filename: '06_how_glass_is_made_sand.mp4',
      drive_created_time: '2026-11-22T18:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 14680064,
      position: 6,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: '2026-11-23T20:00:00.000Z',
      created_at: '2026-11-23T20:00:00.000Z',
      updated_at: '2026-11-23T20:00:00.000Z',
    },
    {
      id: 'dq-sim-007',
      drive_file_id: 'drive-file-007',
      drive_filename: '07_solar_eclipse_shadow_earth.mp4',
      drive_created_time: '2026-11-23T11:00:00.000Z',
      mime_type: 'video/mp4',
      size_bytes: 20971520,
      position: 7,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: '2026-11-23T20:00:00.000Z',
      created_at: '2026-11-23T20:00:00.000Z',
      updated_at: '2026-11-23T20:00:00.000Z',
    },
  ];

  console.log('--- STEP 1: Syncing 7 Google Drive Videos to FIFO Queue ---');
  for (const v of stagedVideos) {
    await Repository.addDriveQueueItem(v);
  }
  const initialQueue = await DriveFifoQueueService.getQueue();
  assert.strictEqual(initialQueue.length, 7);
  assert.strictEqual(initialQueue[0].drive_file_id, 'drive-file-001');
  assert.strictEqual(initialQueue[6].drive_file_id, 'drive-file-007');
  console.log('  ✓ 7 videos loaded into FIFO queue in strict createdTime order (positions 1 through 7)');

  const day1 = '2027-02-10';
  const day2 = '2027-02-11';
  const day3 = '2027-02-12';
  const day4 = '2027-02-13';

  // Day 1 Pre-slot -> IDLE
  const preSlotTick = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istToUtcMs(day1, '11:30'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(preSlotTick.status, 'IDLE');

  // Day 1 Slot 1 (12:00) -> Video 1
  const d1s1 = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istToUtcMs(day1, '12:00'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(d1s1.status, 'PUBLISHED');
  assert.strictEqual(d1s1.publishedVideo?.driveFileId, 'drive-file-001');
  assert.strictEqual(d1s1.publishedToday, 1);

  // Mid-day (15:00) -> IDLE
  const midTick = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istToUtcMs(day1, '15:00'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(midTick.status, 'IDLE');

  // Day 1 Slot 2 (18:30) -> Video 2 (hits 2/2 cap)
  const d1s2 = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istToUtcMs(day1, '18:30'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(d1s2.status, 'PUBLISHED');
  assert.strictEqual(d1s2.publishedVideo?.driveFileId, 'drive-file-002');
  assert.strictEqual(d1s2.publishedToday, 2);

  // Over-quota check on Day 1 (22:00)
  const capTick = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istToUtcMs(day1, '22:00'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(capTick.status, 'DAILY_CAP_REACHED');
  assert.strictEqual(capTick.publishedToday, 2);
  console.log('  ✓ Day 1: Published Video 1 & Video 2 (2/2 cap enforced)');

  // Day 2..4 FIFO progression
  const d2QuotaInitial = await Repository.getDailyPublishingQuota(day2);
  assert.strictEqual(d2QuotaInitial?.successful_uploads_count ?? 0, 0);

  for (const [day, slot, expectedId, expectedCount] of [
    [day2, '12:00', 'drive-file-003', 1],
    [day2, '18:30', 'drive-file-004', 2],
    [day3, '12:00', 'drive-file-005', 1],
    [day3, '18:30', 'drive-file-006', 2],
    [day4, '12:00', 'drive-file-007', 1],
  ] as const) {
    const tick = await DriveShortsSchedulerService.processSchedulerTick({
      nowMs: istToUtcMs(day, slot),
      mock: true,
      skipDriveSync: true,
    });
    assert.strictEqual(tick.status, 'PUBLISHED');
    assert.strictEqual(tick.publishedVideo?.driveFileId, expectedId);
    assert.strictEqual(tick.publishedToday, expectedCount);
  }

  // Final slot on Day 4 -> QUEUE_EMPTY
  const emptyTick = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istToUtcMs(day4, '18:30'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(emptyTick.status, 'QUEUE_EMPTY');
  console.log('  ✓ Days 2-4: Videos 3..7 published at 2/day in strict FIFO order; QUEUE_EMPTY after #7');

  const finalQueue = await DriveFifoQueueService.getQueue();
  assert.strictEqual(finalQueue.length, 7);
  for (const item of finalQueue) {
    assert.strictEqual(item.queue_status, 'PUBLISHED');
    assert(item.completed_at !== null);
  }

  for (const [d, expectedCnt] of [
    [day1, 2],
    [day2, 2],
    [day3, 2],
    [day4, 1],
  ] as const) {
    const recs = await Repository.getDriveUploadRecords(d);
    assert.strictEqual(recs.length, expectedCnt, `${d} must have ${expectedCnt} receipts`);
    for (const r of recs) {
      assert.strictEqual(r.privacy_status, 'private');
      assert.strictEqual(r.ist_date, d);
    }
  }

  for (const v of stagedVideos) {
    const ai = await Repository.getVideoAiMetadata(v.drive_file_id);
    assert(ai !== null && ai.generation_status === 'COMPLETED');
  }

  console.log('\n================================================================');
  console.log('🎉 7-VIDEO 4-DAY STAGING SIMULATION COMPLETED WITH 100% SUCCESS');
  console.log('================================================================\n');
}

run7VideoSimulation().catch((err) => {
  console.error('\n❌ SIMULATION FAILED:', err);
  process.exit(1);
});
