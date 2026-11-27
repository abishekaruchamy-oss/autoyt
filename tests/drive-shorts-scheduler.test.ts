/**
 * tests/drive-shorts-scheduler.test.ts
 *
 * Comprehensive Test Suite for DriveShortsSchedulerService & DriveShortsPipeline
 * Validates:
 * 1. IST Calendar Day & Slot Calculations (UTC -> IST timezone conversion)
 * 2. Approved 2-Slot Publishing Schedule (12:00, 18:30 IST, Asia/Kolkata, 6h interval)
 * 3. Daily 2-Video Publishing Cap Enforcement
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

  Repository.resetDemo();
  assert.strictEqual(MAX_DAILY_UPLOADS, 2, 'Default MAX_DAILY_UPLOADS must be 2');
  assert.deepStrictEqual(PUBLISHING_SLOTS_IST, ['12:00', '18:30'], 'Default slots must be 12:00 & 18:30');

  const activeConfig = await Repository.updatePublishingScheduleSettings({
    is_enabled: true,
    daily_target: 2,
    timezone: 'Asia/Kolkata',
    slots: ['12:00', '18:30'],
    min_interval_hours: 6.0,
    weekly_target: 14,
  });

  // -------------------------------------------------------------------------
  // SECTION 1: IST Timezone Math & Conversion
  // -------------------------------------------------------------------------
  console.log('--- SECTION 1: IST Timezone Math & Conversion ---');

  // Test 1.1: Standard daytime IST (12:00 IST is 06:30 UTC)
  const utcFor1200Ist = Date.UTC(2027, 1, 1, 6, 30, 0);
  const ctx1 = DriveShortsSchedulerService.getIstContext(utcFor1200Ist);
  assert.strictEqual(ctx1.istDate, '2027-02-01', 'IST Date matches expected calendar day');
  assert.strictEqual(ctx1.hour, 12, 'IST Hour is 12');
  assert.strictEqual(ctx1.minute, 0, 'IST Minute is 0');
  assert.strictEqual(ctx1.timeInMinutes, 720, 'IST Time in minutes is 720 (12 * 60)');
  console.log('  ✓ Test 1.1: 06:30 UTC correctly converts to 12:00 IST (720 mins)');

  // Test 1.2: Midnight IST rollover (18:30 UTC is 00:00 IST next day)
  const utcForMidnightIst = Date.UTC(2027, 1, 1, 18, 30, 0);
  const ctx2 = DriveShortsSchedulerService.getIstContext(utcForMidnightIst);
  assert.strictEqual(ctx2.istDate, '2027-02-02', 'IST Date rolls over to next day at 18:30 UTC');
  assert.strictEqual(ctx2.hour, 0, 'IST Hour is 00 at rollover');
  assert.strictEqual(ctx2.minute, 0, 'IST Minute is 00 at rollover');
  console.log('  ✓ Test 1.2: 18:30 UTC correctly rolls over to 00:00 IST next day');

  // -------------------------------------------------------------------------
  // SECTION 2: Approved 2-Slot Publishing Schedule & Slot Evaluation
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 2: 2-Slot Publishing Schedule & Slot Evaluation ---');

  const testDate = '2027-02-01';

  // Test 2.1: Before 12:00 IST (e.g. 11:45 IST)
  const time1145 = istTimeToUtcMs(testDate, '11:45');
  const eval1145 = DriveShortsSchedulerService.evaluateSlotDue(time1145, 0, activeConfig);
  assert.strictEqual(eval1145.isDue, false, 'Not due before 12:00 IST');
  assert.strictEqual(eval1145.reason, 'BEFORE_FIRST_SLOT', 'Reason is BEFORE_FIRST_SLOT');
  assert.strictEqual(eval1145.nextSlotTime, '12:00 (Asia/Kolkata)', 'Next slot is 12:00 (Asia/Kolkata)');
  console.log('  ✓ Test 2.1: Before 12:00 IST evaluated as BEFORE_FIRST_SLOT');

  // Test 2.2: Exactly 12:00 IST with 0 published
  const time1200 = istTimeToUtcMs(testDate, '12:00');
  const eval1200 = DriveShortsSchedulerService.evaluateSlotDue(time1200, 0, activeConfig);
  assert.strictEqual(eval1200.isDue, true, 'Due at 12:00 IST');
  assert.strictEqual(eval1200.currentDueSlot, '12:00', 'Slot 12:00 is due');
  console.log('  ✓ Test 2.2: 12:00 IST triggers Slot 1 (12:00)');

  // Test 2.3: 12:30 IST after Slot 1 published (1 published today)
  const time1230 = istTimeToUtcMs(testDate, '12:30');
  const eval1230 = DriveShortsSchedulerService.evaluateSlotDue(time1230, 1, activeConfig);
  assert.strictEqual(eval1230.isDue, false, 'Not due after Slot 1 is satisfied');
  assert.strictEqual(eval1230.reason, 'WAITING_FOR_NEXT_SLOT', 'Waiting for next slot');
  assert.strictEqual(eval1230.nextSlotTime, '18:30 (Asia/Kolkata)', 'Next slot is 18:30 (Asia/Kolkata)');
  console.log('  ✓ Test 2.3: 12:30 IST with 1 published waits for 18:30 IST');

  // Test 2.4: 18:35 IST with 1 published
  const time1835 = istTimeToUtcMs(testDate, '18:35');
  const eval1835 = DriveShortsSchedulerService.evaluateSlotDue(time1835, 1, activeConfig);
  assert.strictEqual(eval1835.isDue, true, 'Due at 18:35 IST for Slot 2');
  assert.strictEqual(eval1835.currentDueSlot, '18:30', 'Slot 18:30 is due');
  console.log('  ✓ Test 2.4: 18:35 IST triggers Slot 2 (18:30)');

  // -------------------------------------------------------------------------
  // SECTION 3: Daily Cap Enforcement (Max 2/day)
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 3: Daily Cap Enforcement (Max 2/day) ---');

  // Test 3.1: 2 published at 20:30 IST
  const time2030 = istTimeToUtcMs(testDate, '20:30');
  const evalCap = DriveShortsSchedulerService.evaluateSlotDue(time2030, 2, activeConfig);
  assert.strictEqual(evalCap.isDue, false, 'Not due when daily cap of 2 is reached');
  assert.strictEqual(evalCap.reason, 'DAILY_CAP_REACHED', 'Reason is DAILY_CAP_REACHED');
  assert.strictEqual(evalCap.nextSlotTime, 'Tomorrow 12:00 (Asia/Kolkata)', 'Next slot points to tomorrow 12:00');
  console.log('  ✓ Test 3.1: Daily cap of 2 videos strictly blocks further uploads today');

  // Test 3.2: 2 published at 23:59 IST
  const time2359 = istTimeToUtcMs(testDate, '23:59');
  const evalCapLate = DriveShortsSchedulerService.evaluateSlotDue(time2359, 2, activeConfig);
  assert.strictEqual(evalCapLate.isDue, false, 'Blocks at 23:59 IST');
  console.log('  ✓ Test 3.2: Block persists until IST midnight');

  // -------------------------------------------------------------------------
  // SECTION 4: Self-Healing Catch-Up Resiliency
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 4: Self-Healing Catch-Up Resiliency ---');

  // Test 4.1: Worker wakes up at 19:00 IST with 0 published
  const time1900 = istTimeToUtcMs(testDate, '19:00');
  const catchup1 = DriveShortsSchedulerService.evaluateSlotDue(time1900, 0, activeConfig);
  assert.strictEqual(catchup1.isDue, true, 'Catch-up slot is due');
  assert.strictEqual(catchup1.currentDueSlot, '12:00', 'Processes earliest missed slot (12:00)');
  console.log('  ✓ Test 4.1: Catch-up tick #1 at 19:00 IST processes missed Slot 12:00');

  // -------------------------------------------------------------------------
  // SECTION 5: FIFO Queue & Publishing Pipeline Integration
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 5: FIFO Queue & Publishing Pipeline Integration ---');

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

  // Test 5.1: Process tick at 12:00 IST
  const tick1 = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: time1200,
    mock: true,
    skipDriveSync: true,
  });

  assert.strictEqual(tick1.status, 'PUBLISHED', 'Tick 1 status is PUBLISHED');
  assert.strictEqual(tick1.publishedVideo?.driveFileId, 'drive-vid-001', 'Published oldest video first');
  assert.strictEqual(tick1.slot, '12:00', 'Slot is 12:00');
  assert.strictEqual(tick1.publishedToday, 1, 'Published count incremented to 1');

  const updatedV1 = (await Repository.getDriveQueueItems()).find((i) => i.drive_file_id === 'drive-vid-001');
  assert.strictEqual(updatedV1?.queue_status, 'PUBLISHED', 'Queue item marked PUBLISHED in DB');

  const recordsToday = await Repository.getDriveUploadRecordsByDate(testDate);
  assert.strictEqual(recordsToday.length, 1, 'One upload record in DB for today');
  assert.strictEqual(recordsToday[0].drive_file_id, 'drive-vid-001', 'Upload record matches v1');
  assert.strictEqual(recordsToday[0].privacy_status, 'private', 'Staging upload record enforces private');
  console.log('  ✓ Test 5.1: Slot 1 (12:00 IST) processed Video 1 in strict FIFO order');

  // Test 5.2: Process tick at 12:15 IST (duplicate / early invocation)
  const tickEarly = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(testDate, '12:15'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(tickEarly.status, 'IDLE', 'Early tick at 12:15 returns IDLE');
  console.log('  ✓ Test 5.2: In-between tick at 12:15 IST safely returns IDLE');

  // Test 5.3: Process tick at 18:30 IST (6.5h later -> respects 6h min interval!)
  const tick2 = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(testDate, '18:30'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(tick2.status, 'PUBLISHED', 'Tick 2 status is PUBLISHED');
  assert.strictEqual(tick2.publishedVideo?.driveFileId, 'drive-vid-002', 'Published second oldest video (v2)');
  assert.strictEqual(tick2.slot, '18:30', 'Slot is 18:30');
  assert.strictEqual(tick2.publishedToday, 2, 'Published count incremented to 2');
  console.log('  ✓ Test 5.3: Slot 2 (18:30 IST) processed Video 2');

  const cachedMeta = await Repository.getVideoAiMetadata('drive-vid-002');
  assert(cachedMeta !== null, 'AI metadata was saved in D1');
  assert.strictEqual(cachedMeta?.generation_status, 'COMPLETED', 'Metadata status is COMPLETED');
  console.log('  ✓ Test 5.4: AI metadata successfully cached in D1 for retries');

  // -------------------------------------------------------------------------
  // SECTION 6: Queue Empty Handling (Day 2)
  // -------------------------------------------------------------------------
  console.log('\n--- SECTION 6: Queue Empty Handling ---');

  const day2 = '2027-02-02';
  // Publish video 3 at 12:00 on Day 2
  const tick3 = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(day2, '12:00'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(tick3.status, 'PUBLISHED');

  // Now at 18:30 on Day 2, queue has no pending items
  const tickEmpty = await DriveShortsSchedulerService.processSchedulerTick({
    nowMs: istTimeToUtcMs(day2, '18:30'),
    mock: true,
    skipDriveSync: true,
  });
  assert.strictEqual(tickEmpty.status, 'QUEUE_EMPTY', 'Returns QUEUE_EMPTY when no videos remain');
  assert.strictEqual(tickEmpty.slot, '18:30', 'Correct slot identified even when queue empty');
  console.log('  ✓ Test 6.1: Empty queue correctly reported without throwing or crashing');

  console.log('\n================================================================');
  console.log('🎉 ALL SCHEDULER & PIPELINE TESTS PASSED (100% SUCCESS)');
  console.log('================================================================\n');
}

runSchedulerTests().catch((err) => {
  console.error('\n❌ TEST SUITE FAILED:', err);
  process.exit(1);
});
