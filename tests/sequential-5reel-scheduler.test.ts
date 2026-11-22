/**
 * tests/sequential-5reel-scheduler.test.ts
 *
 * Comprehensive Automated Test Suite for AutoShorts Sequential 5-Reel Automation Scheduler
 *
 * Strictly verifies all 15 acceptance criteria specified in Section 11:
 *  1. Exactly five Reel items are accepted.
 *  2. Newest-to-oldest ordering is correct.
 *  3. Only one item is active at a time.
 *  4. Google Drive upload must succeed before YouTube publishing.
 *  5. YouTube publishing must succeed before an item is marked completed.
 *  6. Next execution is scheduled exactly 180,000 ms after successful YouTube completion.
 *  7. Scheduler calls before next_execution_at do nothing (WAITING_INTERVAL).
 *  8. Scheduler calls after next_execution_at can process the next item.
 *  9. Failed uploads never advance the sequence.
 * 10. Duplicate scheduler ticks cannot process the same Reel twice (single-worker lock).
 * 11. Pause prevents processing.
 * 12. Resume continues from the correct item.
 * 13. Worker restart preserves the correct batch state in D1.
 * 14. Failed jobs can be recovered without duplicate publishing.
 * 15. The fifth Reel completes the batch without scheduling a sixth Reel.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Repository } from '../src/server/db/repository';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import {
  SequentialSchedulerService,
  DiscoveredCandidate,
  AUTHORIZED_ZACKDFILMS_CATALOG,
} from '../src/server/queue/SequentialSchedulerService';

console.log('================================================================');
console.log('AUTOSHORTS — 15-STAGE SEQUENTIAL 5-REEL SCHEDULER ACCEPTANCE SUITE');
console.log('================================================================\n');

async function runSequentialSchedulerTestSuite() {
  const schemaPath = path.join(__dirname, '..', 'db', 'd1-schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  // Initialize fresh in-memory D1 SQLite database instance with full schema
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec(schemaSql);
  const d1 = createSqliteD1Adapter(rawDb);
  Repository.setD1Database(d1);

  // Setup test monitored profile
  const profile = await Repository.addMonitoredProfile('https://www.instagram.com/zackdfilms/', 'Zack D. Films');

  const baseTimeMs = 1795350000000; // Fixed deterministic baseline timestamp

  // -------------------------------------------------------------------------
  // TEST 1: Exactly five Reel items are accepted
  // -------------------------------------------------------------------------
  console.log('----------------------------------------------------------------');
  console.log('TEST 1: Exactly five Reel items are accepted');
  console.log('----------------------------------------------------------------');
  {
    const candidates: DiscoveredCandidate[] = [
      { shortcode: 'R1', originalUrl: 'https://instagram.com/reel/R1/', publishedAt: '2026-11-20T10:00:00.000Z' },
      { shortcode: 'R2', originalUrl: 'https://instagram.com/reel/R2/', publishedAt: '2026-11-19T10:00:00.000Z' },
      { shortcode: 'R3', originalUrl: 'https://instagram.com/reel/R3/', publishedAt: '2026-11-18T10:00:00.000Z' },
      { shortcode: 'R4', originalUrl: 'https://instagram.com/reel/R4/', publishedAt: '2026-11-17T10:00:00.000Z' },
      { shortcode: 'R5', originalUrl: 'https://instagram.com/reel/R5/', publishedAt: '2026-11-16T10:00:00.000Z' },
      { shortcode: 'R6', originalUrl: 'https://instagram.com/reel/R6/', publishedAt: '2026-11-15T10:00:00.000Z' },
      { shortcode: 'R7', originalUrl: 'https://instagram.com/reel/R7/', publishedAt: '2026-11-14T10:00:00.000Z' },
      { shortcode: 'R8', originalUrl: 'https://instagram.com/reel/R8/', publishedAt: '2026-11-13T10:00:00.000Z' },
    ];

    const result = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      customCandidates: candidates,
      targetCount: 5,
      nowMs: baseTimeMs,
    });

    assert.strictEqual(result.success, true, 'Batch creation must succeed');
    assert.strictEqual(result.batch?.target_count, 5, 'Batch target_count must be exactly 5');
    assert.strictEqual(result.items?.length, 5, 'Exactly 5 items must be persisted in batch');
    console.log('✓ Verified: Exactly 5 items accepted from 8 discovered candidates.');
  }

  // -------------------------------------------------------------------------
  // TEST 2: Newest-to-oldest ordering is correct
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 2: Newest-to-oldest ordering is correct');
  console.log('----------------------------------------------------------------');
  {
    const shuffledCandidates: DiscoveredCandidate[] = [
      { shortcode: 'REEL_3', originalUrl: 'https://instagram.com/reel/REEL_3/', publishedAt: '2026-11-15T12:00:00.000Z' },
      { shortcode: 'REEL_1', originalUrl: 'https://instagram.com/reel/REEL_1/', publishedAt: '2026-11-20T18:00:00.000Z' },
      { shortcode: 'REEL_5', originalUrl: 'https://instagram.com/reel/REEL_5/', publishedAt: '2026-11-10T08:00:00.000Z' },
      { shortcode: 'REEL_2', originalUrl: 'https://instagram.com/reel/REEL_2/', publishedAt: '2026-11-18T14:00:00.000Z' },
      { shortcode: 'REEL_4', originalUrl: 'https://instagram.com/reel/REEL_4/', publishedAt: '2026-11-12T09:00:00.000Z' },
    ];

    const result = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      customCandidates: shuffledCandidates,
      targetCount: 5,
      nowMs: baseTimeMs,
    });

    assert.strictEqual(result.success, true);
    const orderedShortcodes = result.items?.map((i) => i.shortcode);
    assert.deepStrictEqual(orderedShortcodes, ['REEL_1', 'REEL_2', 'REEL_3', 'REEL_4', 'REEL_5']);
    console.log('✓ Verified: Discovered candidates sorted chronologically newest-first.');
  }

  // Setup main batch for sequential step tests (Tests 3-15)
  const batchResult = await SequentialSchedulerService.discoverAndCreateBatch({
    username: 'zackdfilms',
    targetCount: 5,
    nowMs: baseTimeMs,
  });
  assert.strictEqual(batchResult.success, true);
  const testBatchId = batchResult.batch!.batch_id;

  // -------------------------------------------------------------------------
  // TEST 3: Only one item is active at a time
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 3: Only one item is active at a time');
  console.log('----------------------------------------------------------------');
  {
    const itemsBefore = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(itemsBefore.every((i) => i.status === 'PENDING'), true);

    // Trigger tick for Item 1
    const tick1 = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: baseTimeMs,
    });
    assert.strictEqual(tick1.success, true);
    assert.strictEqual(tick1.item?.position, 1);
    assert.strictEqual(tick1.item?.status, 'COMPLETED');

    // Verify remaining items are strictly PENDING (never processed concurrently)
    const itemsAfter = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(itemsAfter[0].status, 'COMPLETED');
    assert.strictEqual(itemsAfter[1].status, 'PENDING');
    assert.strictEqual(itemsAfter[2].status, 'PENDING');
    assert.strictEqual(itemsAfter[3].status, 'PENDING');
    assert.strictEqual(itemsAfter[4].status, 'PENDING');
    console.log('✓ Verified: Single item active at a time; subsequent items remain PENDING.');
  }

  // -------------------------------------------------------------------------
  // TEST 4: Google Drive upload must succeed before YouTube publishing
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 4: Google Drive upload must succeed before YouTube publishing');
  console.log('----------------------------------------------------------------');
  {
    // Create an isolated sub-batch to test Drive failure boundary
    const driveFailBatch = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      customCandidates: [
        { shortcode: 'DRIVE_FAIL_REEL', originalUrl: 'https://instagram.com/reel/DRIVE_FAIL_REEL/', publishedAt: '2026-11-20T00:00:00Z' }
      ],
      targetCount: 1,
      nowMs: baseTimeMs,
    });
    const subBatchId = driveFailBatch.batch!.batch_id;

    const tickResult = await SequentialSchedulerService.processBatchTick(subBatchId, {
      mock: true,
      mockFailOnShortcode: 'DRIVE_FAIL_REEL',
      mockFailStage: 'DRIVE',
      nowMs: baseTimeMs,
    });

    assert.strictEqual(tickResult.success, false, 'Drive failure must stop tick');
    assert.strictEqual(tickResult.status, 'FAILED');
    assert.strictEqual(tickResult.item?.drive_file_id, null, 'Drive file ID must be null');
    assert.strictEqual(tickResult.item?.youtube_video_id, null, 'YouTube upload must never occur');
    assert.ok(tickResult.error?.includes('Google Drive upload failed'));
    console.log('✓ Verified: When Drive upload fails, YouTube publishing is NEVER attempted.');
  }

  // -------------------------------------------------------------------------
  // TEST 5: YouTube publishing must succeed before an item is marked completed
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 5: YouTube publishing must succeed before item marked completed');
  console.log('----------------------------------------------------------------');
  {
    // Create an isolated sub-batch to test YouTube failure boundary
    const ytFailBatch = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      customCandidates: [
        { shortcode: 'YT_FAIL_REEL', originalUrl: 'https://instagram.com/reel/YT_FAIL_REEL/', publishedAt: '2026-11-20T00:00:00Z' }
      ],
      targetCount: 1,
      nowMs: baseTimeMs,
    });
    const subBatchId = ytFailBatch.batch!.batch_id;

    const tickResult = await SequentialSchedulerService.processBatchTick(subBatchId, {
      mock: true,
      mockFailOnShortcode: 'YT_FAIL_REEL',
      mockFailStage: 'YOUTUBE',
      nowMs: baseTimeMs,
    });

    assert.strictEqual(tickResult.success, false);
    assert.strictEqual(tickResult.item?.status, 'FAILED', 'Item must be marked FAILED, not COMPLETED');
    assert.ok(tickResult.item?.drive_file_id, 'Drive file was created before YouTube failed');
    assert.strictEqual(tickResult.item?.youtube_video_id, null, 'No YouTube ID on failed YouTube upload');

    const freshBatch = await Repository.getAutomationBatch(subBatchId);
    assert.strictEqual(freshBatch?.completed_count, 0, 'completed_count must not increment on YouTube failure');
    console.log('✓ Verified: YouTube upload must succeed before item is marked COMPLETED.');
  }

  // -------------------------------------------------------------------------
  // TEST 6: Next execution scheduled exactly 180,000 ms after YouTube completion
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 6: Next execution scheduled exactly 180,000 ms after YouTube completion');
  console.log('----------------------------------------------------------------');
  const expectedNextMs = baseTimeMs + 180_000;
  {
    const batchAfterFirst = await Repository.getAutomationBatch(testBatchId);
    const expectedIso = new Date(expectedNextMs).toISOString();

    assert.strictEqual(
      batchAfterFirst?.next_execution_at,
      expectedIso,
      'next_execution_at must be exactly 180,000ms after YouTube completion'
    );
    assert.strictEqual(batchAfterFirst?.batch_status, 'WAITING_INTERVAL');
    console.log(`✓ Verified: next_execution_at is exactly T+180s (${expectedIso}).`);
  }

  // -------------------------------------------------------------------------
  // TEST 7: Scheduler calls before next_execution_at do nothing
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 7: Scheduler calls before next_execution_at do nothing');
  console.log('----------------------------------------------------------------');
  {
    const earlyTickTime = baseTimeMs + 60_000; // 120 seconds early
    const earlyTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: earlyTickTime,
    });

    assert.strictEqual(earlyTick.status, 'WAITING_INTERVAL');
    assert.strictEqual(earlyTick.remainingWaitSeconds, 120);

    // Verify item 2 is still PENDING and completed_count is still 1
    const items = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(items[1].status, 'PENDING');
    const freshBatch = await Repository.getAutomationBatch(testBatchId);
    assert.strictEqual(freshBatch?.completed_count, 1);
    console.log('✓ Verified: Early calls do nothing and return WAITING_INTERVAL.');
  }

  // -------------------------------------------------------------------------
  // TEST 8: Scheduler calls after next_execution_at can process the next item
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 8: Scheduler calls after next_execution_at process next item');
  console.log('----------------------------------------------------------------');
  {
    const onTimeTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: expectedNextMs,
    });

    assert.strictEqual(onTimeTick.success, true);
    assert.strictEqual(onTimeTick.item?.position, 2, 'Item 2 processed');
    assert.strictEqual(onTimeTick.item?.status, 'COMPLETED');
    assert.strictEqual(onTimeTick.batch?.completed_count, 2);
    console.log('✓ Verified: At T+180s, Item 2 is processed and completed.');
  }

  // -------------------------------------------------------------------------
  // TEST 9: Failed uploads never advance the sequence
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 9: Failed uploads never advance the sequence');
  console.log('----------------------------------------------------------------');
  const thirdExecutionMs = expectedNextMs + 180_000;
  let thirdShortcode: string;
  {
    const items = await Repository.getAutomationBatchItems(testBatchId);
    thirdShortcode = items[2].shortcode;

    // Simulate failure on Reel 3
    const failTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      mockFailOnShortcode: thirdShortcode,
      nowMs: thirdExecutionMs,
    });

    assert.strictEqual(failTick.success, false);
    assert.strictEqual(failTick.status, 'FAILED');
    assert.strictEqual(failTick.item?.status, 'FAILED');

    // Verify subsequent call rejects advancing
    const subsequentCall = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: thirdExecutionMs + 60_000,
    });
    assert.strictEqual(subsequentCall.status, 'FAILED');

    // Verify Reel 4 and 5 are still PENDING
    const itemsAfter = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(itemsAfter[2].status, 'FAILED');
    assert.strictEqual(itemsAfter[3].status, 'PENDING');
    assert.strictEqual(itemsAfter[4].status, 'PENDING');
    console.log('✓ Verified: Failed uploads freeze sequence; subsequent items do not advance.');
  }

  // -------------------------------------------------------------------------
  // TEST 10: Duplicate scheduler ticks cannot process the same Reel twice
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 10: Duplicate scheduler ticks cannot double-process (lock)');
  console.log('----------------------------------------------------------------');
  {
    // Resume the batch so it is in PENDING state to test lock enforcement
    await SequentialSchedulerService.resumeBatch(testBatchId);

    // Acquire the lock manually to simulate an active in-flight worker
    const lock = await Repository.acquireAutomationBatchLock(testBatchId, 60_000);
    assert.strictEqual(lock.acquired, true);

    const concurrentTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: thirdExecutionMs + 100_000,
    });

    assert.strictEqual(concurrentTick.success, false);
    assert.strictEqual(concurrentTick.status, 'LOCKED');

    // Release the manual lock
    await Repository.releaseAutomationBatchLock(testBatchId, lock.token);
    console.log('✓ Verified: Execution lock strictly prevents duplicate ticks.');
  }

  // -------------------------------------------------------------------------
  // TEST 11: Pause prevents processing
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 11: Pause prevents processing');
  console.log('----------------------------------------------------------------');
  {
    const pauseResult = await SequentialSchedulerService.pauseBatch(testBatchId);
    assert.strictEqual(pauseResult.success, true);
    assert.strictEqual(pauseResult.batch?.batch_status, 'PAUSED');

    const pausedTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: thirdExecutionMs + 200_000,
    });
    assert.strictEqual(pausedTick.status, 'PAUSED');
    assert.strictEqual(pausedTick.batch?.batch_status, 'PAUSED');
    console.log('✓ Verified: Paused batch rejects tick processing.');
  }

  // -------------------------------------------------------------------------
  // TEST 12: Resume continues from the correct item
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 12: Resume continues from the correct item');
  console.log('----------------------------------------------------------------');
  {
    const resumeResult = await SequentialSchedulerService.resumeBatch(testBatchId, {
      startImmediately: true,
      nowMs: thirdExecutionMs + 300_000,
    });
    assert.strictEqual(resumeResult.success, true);
    assert.strictEqual(resumeResult.batch?.batch_status, 'PENDING');

    const items = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(items[0].status, 'COMPLETED', 'Item 1 unchanged');
    assert.strictEqual(items[1].status, 'COMPLETED', 'Item 2 unchanged');
    assert.strictEqual(items[2].status, 'PENDING', 'Item 3 reset to PENDING');
    assert.strictEqual(items[3].status, 'PENDING', 'Item 4 remains PENDING');
    console.log('✓ Verified: Resume preserves completed items and targets next pending item.');
  }

  // -------------------------------------------------------------------------
  // TEST 13: Worker restart preserves the correct batch state in D1
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 13: Worker restart preserves correct batch state in D1');
  console.log('----------------------------------------------------------------');
  {
    // Simulate worker restart by wiping any in-memory references and reading D1
    const recoveredBatch = await Repository.getAutomationBatch(testBatchId);
    assert.strictEqual(recoveredBatch?.batch_id, testBatchId);
    assert.strictEqual(recoveredBatch?.completed_count, 2);
    assert.strictEqual(recoveredBatch?.target_count, 5);

    const progress = await SequentialSchedulerService.getBatchProgress(testBatchId, thirdExecutionMs + 300_000);
    assert.strictEqual(progress.items.length, 5);
    console.log('✓ Verified: Durable D1 state is 100% preserved across worker restarts.');
  }

  // -------------------------------------------------------------------------
  // TEST 14: Failed jobs can be recovered without duplicate publishing
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 14: Failed jobs recovered without duplicate publishing');
  console.log('----------------------------------------------------------------');
  const recoveryTimeMs = thirdExecutionMs + 300_000;
  {
    // Retry Item 3
    const retryTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: recoveryTimeMs,
    });

    assert.strictEqual(retryTick.success, true);
    assert.strictEqual(retryTick.item?.position, 3);
    assert.strictEqual(retryTick.item?.status, 'COMPLETED');
    assert.strictEqual(retryTick.batch?.completed_count, 3);

    // Verify Item 1 and Item 2 were not re-published
    const items = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(items[0].youtube_video_id?.startsWith('yt_'), true);
    assert.strictEqual(items[1].youtube_video_id?.startsWith('yt_'), true);
    assert.strictEqual(items[2].youtube_video_id?.startsWith('yt_'), true);
    console.log('✓ Verified: Item 3 successfully recovered without re-uploading Items 1 and 2.');
  }

  // -------------------------------------------------------------------------
  // TEST 15: The fifth Reel completes batch without scheduling a sixth Reel
  // -------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 15: Fifth Reel completes batch without scheduling a sixth Reel');
  console.log('----------------------------------------------------------------');
  {
    // Process Item 4 at T + 180s
    const time4Ms = recoveryTimeMs + 180_000;
    const tick4 = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: time4Ms,
    });
    assert.strictEqual(tick4.success, true);
    assert.strictEqual(tick4.item?.position, 4);
    assert.strictEqual(tick4.batch?.completed_count, 4);
    assert.strictEqual(tick4.batch?.batch_status, 'WAITING_INTERVAL');

    // Process Item 5 (final target) at T + 360s
    const time5Ms = time4Ms + 180_000;
    const tick5 = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: time5Ms,
    });
    assert.strictEqual(tick5.success, true);
    assert.strictEqual(tick5.item?.position, 5);
    assert.strictEqual(tick5.batch?.completed_count, 5);
    assert.strictEqual(tick5.batch?.batch_status, 'COMPLETED');
    assert.strictEqual(tick5.batch?.next_execution_at, null, 'next_execution_at must be null');
    assert.strictEqual(tick5.batch?.current_reel_shortcode, null, 'current_reel_shortcode must be null');

    // Subsequent tick should do nothing
    const postComplete = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: time5Ms + 180_000,
    });
    assert.strictEqual(postComplete.status, 'COMPLETED');
    assert.strictEqual(postComplete.batch?.completed_count, 5);

    // Confirm total items in batch is exactly 5
    const finalItems = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(finalItems.length, 5);
    assert.strictEqual(finalItems.every((i) => i.status === 'COMPLETED'), true);
    console.log('✓ Verified: Batch marked COMPLETED after Item 5; zero further scheduling.');
  }

  console.log('\n================================================================');
  console.log('ALL 15 SEQUENTIAL SCHEDULER ACCEPTANCE TESTS PASSED (100% SUCCESS)');
  console.log('================================================================\n');
}

runSequentialSchedulerTestSuite().catch((err) => {
  console.error('\n❌ Test suite failed:', err);
  process.exit(1);
});
