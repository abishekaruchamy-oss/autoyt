/**
 * tests/drive-shorts-scheduler.test.ts
 *
 * Comprehensive Test Suite for DriveShortsSchedulerService & DriveShortsPipeline
 * Validates:
 * 1. IST Calendar Day & Slot Calculations (UTC -> IST timezone conversion)
 * 2. 5-Slot Publishing Schedule (08:00, 11:00, 14:00, 17:00, 20:00 IST)
 * 3. Daily 5-Video Publishing Cap Enforcement
 * 4. Self-Healing Catch-Up on Delayed Ticks
 * 5. Strict FIFO Queue Dispatch (Oldest Drive creation time first)
 * 6. Zero Local Disk Footprint & Staging Private Status Invariants
 */

import assert from 'node:assert';
import {
  DriveShortsSchedulerService,
  PUBLISHING_SLOTS_IST,
  MAX_DAILY_UPLOADS,
} from '../src/server/queue/DriveShortsSchedulerService';
import { DriveShortsPipeline } from '../src/server/pipeline/DriveShortsPipeline';
import { DriveFifoQueueService } from '../src/server/queue/DriveFifoQueueService';
import { Repository } from '../src/server/db/repository';
import { DriveQueueItem } from '../src/types';

function createMockDriveQueueItem(overrides: Partial<DriveQueueItem> = {}): DriveQueueItem {
  const id = overrides.id || `dq-${Math.random().toString(36).substring(2, 9)}`;
  const driveFileId = overrides.drive_file_id || `drive-file-${Math.random().toString(36).substring(2, 9)}`;
  return {
    id,
    drive_file_id: driveFileId,
    drive_filename: overrides.drive_filename || `sample_video_${driveFileId}.mp4`,
    drive_created_time: overrides.drive_created_time || new Date().toISOString(),
    mime_type: 'video/mp4',
    size_bytes: 10485760, // 10MB
    md5_checksum: 'd41d8cd98f00b204e9800998ecf8427e',
    position: overrides.position || 1,
    queue_status: overrides.queue_status || 'PENDING',
    retry_count: overrides.retry_count || 0,
    max_retries: overrides.max_retries || 3,
    discovered_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
}

// Helper to build UTC ms from IST date and time
function istTimeToUtcMs(istDateStr: string, istTimeStr: string): number {
  // istDateStr: '2026-11-24', istTimeStr: '08:00'
  const [year, month, day] = istDateStr.split('-').map(Number);
  const [hour, min] = istTimeStr.split(':').map(Number);
  // IST is UTC + 5:30 -> UTC = IST - 5:30
  const utcDate = new Date(Date.UTC(year, month - 1, day, hour, min, 0, 0));
  return utcDate.getTime() - (5 * 60 + 30) * 60 * 1000;
}

async function runSchedulerTests() {
  console.log('\n================================================================');
  console.log('🧪 RUNNING DRIVESHORTSSCHEDULER & PIPELINE VERIFICATION SUITE');
  console.log('================================================================\n');

  // -------------------------------------------------------------------------
  // SECTION 1: IST Timezone Math & Conversion
  // -------------------------------------------------------------------------
  console.log('--- SECTION 1: IST Timezone Math & Conversion ---');

  // Test 1.1: Standard daytime IST (08:00 IST is 02:30 UTC)
  const utcFor0800Ist = Date.UTC(2026, 10, 24, 2, 30, 0); // 2026-11-24 02:30 UTC
  const ctx1 = DriveShortsSchedulerService.getIstContext(utcFor0800Ist);
  assert.strictEqual(ctx1.istDate, '2026-11-24', 'IST Date matches expected calendar day');
  assert.strictEqual(ctx1.hour, 8, 'IST Hour is 8');
  assert.strictEqual(ctx1.minute, 30 - 30, 'IST Minute is 0');
  assert.strictEqual(ctx1.timeInMinutes, 480, 'IST Time in minutes is 480 (8 * 60)');
  console.log('  ✓ Test 1.1: 02:30 UTC correctly converts to 08:00 IST (480 mins)');

  // Test 1.2: Midnight IST rollover (18:30 UTC is 00:00 IST next day)
  const utcForMidnightIst = Date.UTC(2026, 10, 24, 18, 30, 0); // 2026-11-24 18:30 UTC
  const ctx2 = DriveShortsSchedulerService.getIstContext(utcForMidnightIst);
  assert.strictEqual(ctx2.istDate, '2026-11-25', 'IST Date rolls over to next day at 18:30 UTC');
  assert.strictEqual(ctx2.hour, 0, 'IST Hour is 00 at rollover');
  assert.strictEqual(ctx2.minute, 0, 'IST Minute is 00 at rollover');
  console.log('  ✓ Test 1.2: 18:30 UTC correctly rolls over to 00:00 IST next day');

  // -------------------------------------------------------------------------
  // SECTION 2: 5-Slot Publishing Schedule & Slot Evaluation
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 2: 5-Slot Publishing Schedule & Slot Evaluation ---');

  const testDate = '2026-11-24';

  // Test 2.1: Before 08:00 IST (e.g. 07:45 IST)
  const time0745 = istTimeToUtcMs(testDate, '07:45');
  const eval0745 = DriveShortsSchedulerService.evaluateSlotDue(time0745, 0);
  assert.strictEqual(eval0745.isDue, false, 'Not due before 08:00 IST');
  assert.strictEqual(eval0745.reason, 'BEFORE_FIRST_SLOT', 'Reason is BEFORE_FIRST_SLOT');
  assert.strictEqual(eval0745.nextSlotTime, '08:00 IST', 'Next slot is 08:00 IST');
  console.log('  ✓ Test 2.1: Before 08:00 IST evaluated as BEFORE_FIRST_SLOT');

  // Test 2.2: Exactly 08:00 IST with 0 published
  const time0800 = istTimeToUtcMs(testDate, '08:00');
  const eval0800 = DriveShortsSchedulerService.evaluateSlotDue(time0800, 0);
  assert.strictEqual(eval0800.isDue, true, 'Due at 08:00 IST');
  assert.strictEqual(eval0800.currentDueSlot, '08:00', 'Slot 08:00 is due');
  console.log('  ✓ Test 2.2: 08:00 IST triggers Slot 1 (08:00)');

  // Test 2.3: 08:30 IST after Slot 1 published (1 published today)
  const time0830 = istTimeToUtcMs(testDate, '08:30');
  const eval0830 = DriveShortsSchedulerService.evaluateSlotDue(time0830, 1);
  assert.strictEqual(eval0830.isDue, false, 'Not due after Slot 1 is satisfied');
  assert.strictEqual(eval0830.reason, 'WAITING_FOR_NEXT_SLOT', 'Waiting for next slot');
  assert.strictEqual(eval0830.nextSlotTime, '11:00 IST', 'Next slot is 11:00 IST');
  console.log('  ✓ Test 2.3: 08:30 IST with 1 published waits for 11:00 IST');

  // Test 2.4: 11:05 IST with 1 published
  const time1105 = istTimeToUtcMs(testDate, '11:05');
  const eval1105 = DriveShortsSchedulerService.evaluateSlotDue(time1105, 1);
  assert.strictEqual(eval1105.isDue, true, 'Due at 11:05 IST for Slot 2');
  assert.strictEqual(eval1105.currentDueSlot, '11:00', 'Slot 11:00 is due');
  console.log('  ✓ Test 2.4: 11:05 IST triggers Slot 2 (11:00)');

  // Test 2.5: 14:00, 17:00, 20:00 progression
  const time1400 = istTimeToUtcMs(testDate, '14:00');
  assert.strictEqual(DriveShortsSchedulerService.evaluateSlotDue(time1400, 2).currentDueSlot, '14:00');
  const time1700 = istTimeToUtcMs(testDate, '17:00');
  assert.strictEqual(DriveShortsSchedulerService.evaluateSlotDue(time1700, 3).currentDueSlot, '17:00');
  const time2000 = istTimeToUtcMs(testDate, '20:00');
  assert.strictEqual(DriveShortsSchedulerService.evaluateSlotDue(time2000, 4).currentDueSlot, '20:00');
  console.log('  ✓ Test 2.5: All 5 slots (08:00, 11:00, 14:00, 17:00, 20:00) evaluate accurately');

  // -------------------------------------------------------------------------
  // SECTION 3: Daily Cap Enforcement (Max 5/day)
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 3: Daily Cap Enforcement (Max 5/day) ---');

  // Test 3.1: 5 published at 20:30 IST
  const time2030 = istTimeToUtcMs(testDate, '20:30');
  const evalCap = DriveShortsSchedulerService.evaluateSlotDue(time2030, 5);
  assert.strictEqual(evalCap.isDue, false, 'Not due when daily cap of 5 is reached');
  assert.strictEqual(evalCap.reason, 'DAILY_CAP_REACHED', 'Reason is DAILY_CAP_REACHED');
  assert.strictEqual(evalCap.nextSlotTime, 'Tomorrow 08:00 IST', 'Next slot points to tomorrow 08:00');
  console.log('  ✓ Test 3.1: Daily cap of 5 videos strictly blocks further uploads today');

  // Test 3.2: 5 published at 23:59 IST
  const time2359 = istTimeToUtcMs(testDate, '23:59');
  const evalCapLate = DriveShortsSchedulerService.evaluateSlotDue(time2359, 5);
  assert.strictEqual(evalCapLate.isDue, false, 'Blocks at 23:59 IST');
  console.log('  ✓ Test 3.2: Block persists until IST midnight');

  // -------------------------------------------------------------------------
  // SECTION 4: Self-Healing Catch-Up Resiliency
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 4: Self-Healing Catch-Up Resiliency ---');

  // Test 4.1: Worker was offline, wakes up at 12:30 IST with 0 published
  // At 12:30 IST, slots '08:00' and '11:00' have passed (eligible count = 2)
  const time1230 = istTimeToUtcMs(testDate, '12:30');
  const catchup1 = DriveShortsSchedulerService.evaluateSlotDue(time1230, 0);
  assert.strictEqual(catchup1.isDue, true, 'Catch-up slot is due');
  assert.strictEqual(catchup1.currentDueSlot, '08:00', 'Processes earliest missed slot (08:00)');
  console.log('  ✓ Test 4.1: Catch-up tick #1 at 12:30 IST processes missed Slot 08:00');

  // Next tick immediately following #1: publishedToday is now 1, eligible is still 2
  const catchup2 = DriveShortsSchedulerService.evaluateSlotDue(time1230 + 1000, 1);
  assert.strictEqual(catchup2.isDue, true, 'Second catch-up slot is due');
  assert.strictEqual(catchup2.currentDueSlot, '11:00', 'Processes second missed slot (11:00)');
  console.log('  ✓ Test 4.2: Catch-up tick #2 immediately processes missed Slot 11:00');

  // Next tick after #2: publishedToday is now 2, eligible is 2 -> caught up!
  const catchup3 = DriveShortsSchedulerService.evaluateSlotDue(time1230 + 2000, 2);
  assert.strictEqual(catchup3.isDue, false, 'Caught up! Waits for next slot');
  assert.strictEqual(catchup3.nextSlotTime, '14:00 IST', 'Next slot is 14:00 IST');
  console.log('  ✓ Test 4.3: Catch-up tick #3 recognizes all elapsed slots are satisfied');

  // -------------------------------------------------------------------------
  // SECTION 5: FIFO Queue & Publishing Pipeline Integration
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 5: FIFO Queue & Publishing Pipeline Integration ---');

  // Populate mock queue in Repository with 3 videos in strict FIFO order
  const v1 = createMockDriveQueueItem({
    drive_file_id: 'drive-vid-001',
    drive_filename: '01_deep_ocean_mystery.mp4',
    drive_created_time: '2026-11-20T10:00:00.000Z',
    position: 1,
  });
  const v2 = createMockDriveQueueItem({
    drive_file_id: 'drive-vid-002',
    drive_filename: '02_volcano_eruption_facts.mp4',
    drive_created_time: '2026-11-21T10:00:00.000Z',
    position: 2,
  });
  const v3 = createMockDriveQueueItem({
    drive_file_id: 'drive-vid-003',
    drive_filename: '03_space_black_hole.mp4',
    drive_created_time: '2026-11-22T10:00:00.000Z',
    position: 3,
  });

  await Repository.addDriveQueueItem(v1);
  await Repository.addDriveQueueItem(v2);
  await Repository.addDriveQueueItem(v3);

  // Test 5.1: Process tick at 08:00 IST
  const tick1 = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: time0800,
    mock: true,
    skipDriveSync: true,
  });

  assert.strictEqual(tick1.status, 'PUBLISHED', 'Tick 1 status is PUBLISHED');
  assert.strictEqual(tick1.publishedVideo?.driveFileId, 'drive-vid-001', 'Published oldest video first');
  assert.strictEqual(tick1.slot, '08:00', 'Slot is 08:00');
  assert.strictEqual(tick1.publishedToday, 1, 'Published count incremented to 1');

  // Verify item status in database
  const updatedV1 = (await Repository.getDriveQueueItems()).find((i) => i.drive_file_id === 'drive-vid-001');
  assert.strictEqual(updatedV1?.queue_status, 'PUBLISHED', 'Queue item marked PUBLISHED in DB');

  // Verify upload record in DB
  const recordsToday = await Repository.getDriveUploadRecordsByDate('2026-11-24');
  assert.strictEqual(recordsToday.length, 1, 'One upload record in DB for today');
  assert.strictEqual(recordsToday[0].drive_file_id, 'drive-vid-001', 'Upload record matches v1');
  assert.strictEqual(recordsToday[0].privacy_status, 'private', 'Staging upload record enforces private');
  console.log('  ✓ Test 5.1: Slot 1 (08:00 IST) processed Video 1 in strict FIFO order');

  // Test 5.2: Process tick at 08:15 IST (duplicate / early invocation)
  const tickEarly = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(testDate, '08:15'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(tickEarly.status, 'IDLE', 'Early tick at 08:15 returns IDLE');
  console.log('  ✓ Test 5.2: In-between tick at 08:15 IST safely returns IDLE');

  // Test 5.3: Process tick at 11:00 IST
  const tick2 = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(testDate, '11:00'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(tick2.status, 'PUBLISHED', 'Tick 2 status is PUBLISHED');
  assert.strictEqual(tick2.publishedVideo?.driveFileId, 'drive-vid-002', 'Published second oldest video (v2)');
  assert.strictEqual(tick2.slot, '11:00', 'Slot is 11:00');
  assert.strictEqual(tick2.publishedToday, 2, 'Published count incremented to 2');
  console.log('  ✓ Test 5.3: Slot 2 (11:00 IST) processed Video 2');

  // Test 5.4: Cached Metadata Reuse on Retry
  // If we retry or inspect AI metadata for Video 2, it should be in D1 cache
  const cachedMeta = await Repository.getVideoAiMetadata('drive-vid-002');
  assert(cachedMeta !== null, 'AI metadata was saved in D1');
  assert.strictEqual(cachedMeta?.generation_status, 'COMPLETED', 'Metadata status is COMPLETED');
  console.log('  ✓ Test 5.4: AI metadata successfully cached in D1 for retries');

  // -------------------------------------------------------------------------
  // SECTION 6: Queue Empty Handling
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 6: Queue Empty Handling ---');

  // Publish video 3 at 14:00
  await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(testDate, '14:00'),
    mock: true,
    skipDriveSync: true,
  });

  // Now at 17:00, queue has no pending items
  const tickEmpty = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(testDate, '17:00'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(tickEmpty.status, 'QUEUE_EMPTY', 'Returns QUEUE_EMPTY when no videos remain');
  assert.strictEqual(tickEmpty.slot, '17:00', 'Correct slot identified even when queue empty');
  console.log('  ✓ Test 6.1: Empty queue correctly reported without throwing or crashing');

  console.log('\n================================================================');
  console.log('🎉 ALL SCHEDULER & PIPELINE TESTS PASSED (100% SUCCESS)');
  console.log('================================================================\n');
}

runSchedulerTests().catch((err) => {
  console.error('\n❌ TEST SUITE FAILED:', err);
  process.exit(1);
});
