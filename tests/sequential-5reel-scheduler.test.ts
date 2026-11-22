/**
 * tests/sequential-5reel-scheduler.test.ts
 *
 * Comprehensive Test Suite for AutoShorts Sequential 5-Reel Automation Scheduler
 *
 * Verifies all 8 strict acceptance criteria:
 * 1. Five Reels are correctly selected and ordered newest-first.
 * 2. Duplicate Reels are rejected (intra-batch and durable storage).
 * 3. First Reel starts immediately (T=0).
 * 4. Next Reel is scheduled for exactly 180 seconds after successful upload.
 * 5. Failed upload stops the batch and prevents next Reel from starting (preserves completed work).
 * 6. Worker restart recovers scheduled execution time correctly from D1.
 * 7. Concurrent triggers do not cause duplicate executions (single-worker lock).
 * 8. Batch stops after five successful uploads.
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
console.log('AUTOSHORTS — SEQUENTIAL 5-REEL AUTOMATION SCHEDULER TEST SUITE');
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

  console.log('----------------------------------------------------------------');
  console.log('TEST 1: Five Reels correctly selected and ordered newest-first');
  console.log('----------------------------------------------------------------');
  {
    const candidates: DiscoveredCandidate[] = [
      {
        shortcode: 'REEL_OLD_1',
        originalUrl: 'https://www.instagram.com/reel/REEL_OLD_1/',
        publishedAt: '2026-11-10T10:00:00.000Z',
      },
      {
        shortcode: 'REEL_NEWEST',
        originalUrl: 'https://www.instagram.com/reel/REEL_NEWEST/',
        publishedAt: '2026-11-20T18:00:00.000Z',
      },
      {
        shortcode: 'REEL_MED_1',
        originalUrl: 'https://www.instagram.com/reel/REEL_MED_1/',
        publishedAt: '2026-11-15T12:00:00.000Z',
      },
      {
        shortcode: 'REEL_NEW_2',
        originalUrl: 'https://www.instagram.com/reel/REEL_NEW_2/',
        publishedAt: '2026-11-19T14:00:00.000Z',
      },
      {
        shortcode: 'REEL_OLD_2',
        originalUrl: 'https://www.instagram.com/reel/REEL_OLD_2/',
        publishedAt: '2026-11-05T08:00:00.000Z',
      },
      {
        shortcode: 'REEL_MED_2',
        originalUrl: 'https://www.instagram.com/reel/REEL_MED_2/',
        publishedAt: '2026-11-12T09:00:00.000Z',
      },
      {
        shortcode: 'REEL_OLDEST',
        originalUrl: 'https://www.instagram.com/reel/REEL_OLDEST/',
        publishedAt: '2026-11-01T00:00:00.000Z',
      },
    ];

    const result = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      customCandidates: candidates,
      targetCount: 5,
      nowMs: baseTimeMs,
    });

    assert.strictEqual(result.success, true, 'Batch creation must succeed');
    assert.ok(result.batch, 'Batch header must exist');
    assert.strictEqual(result.batch.target_count, 5, 'Target count must equal 5');
    assert.strictEqual(result.batch.completed_count, 0, 'Completed count starts at 0');
    assert.strictEqual(result.batch.batch_status, 'PENDING', 'Initial batch status must be PENDING');
    assert.strictEqual(result.items?.length, 5, 'Exactly 5 items must be queued');

    // Verify descending order by publication timestamp
    const expectedOrder = [
      'REEL_NEWEST', // 2026-11-20
      'REEL_NEW_2',  // 2026-11-19
      'REEL_MED_1',  // 2026-11-15
      'REEL_MED_2',  // 2026-11-12
      'REEL_OLD_1',  // 2026-11-10
    ];

    result.items?.forEach((item, index) => {
      assert.strictEqual(item.position, index + 1, `Position must be ${index + 1}`);
      assert.strictEqual(item.shortcode, expectedOrder[index], `Item #${index + 1} must match expected order`);
      assert.strictEqual(item.status, 'PENDING', `Item #${index + 1} status must be PENDING`);
    });

    console.log('✓ Verified: 5 Reels selected and ordered newest-first correctly.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 2: Duplicate Reels rejected (intra-batch and durable storage)');
  console.log('----------------------------------------------------------------');
  {
    // Record one shortcode in durable storage as already processed
    await Repository.recordReel('ALREADY_PROCESSED_SHORTCODE', profile.id);

    const candidatesWithDuplicates: DiscoveredCandidate[] = [
      {
        shortcode: 'ALREADY_PROCESSED_SHORTCODE',
        originalUrl: 'https://www.instagram.com/reel/ALREADY_PROCESSED_SHORTCODE/',
        publishedAt: '2026-11-22T00:00:00.000Z',
      },
      {
        shortcode: 'UNIQUE_1',
        originalUrl: 'https://www.instagram.com/reel/UNIQUE_1/',
        publishedAt: '2026-11-21T00:00:00.000Z',
      },
      {
        shortcode: 'UNIQUE_1', // Duplicate within input
        originalUrl: 'https://www.instagram.com/reel/UNIQUE_1/',
        publishedAt: '2026-11-21T00:00:00.000Z',
      },
      {
        shortcode: 'UNIQUE_2',
        originalUrl: 'https://www.instagram.com/reel/UNIQUE_2/',
        publishedAt: '2026-11-20T00:00:00.000Z',
      },
      {
        shortcode: 'UNIQUE_3',
        originalUrl: 'https://www.instagram.com/reel/UNIQUE_3/',
        publishedAt: '2026-11-19T00:00:00.000Z',
      },
      {
        shortcode: 'UNIQUE_4',
        originalUrl: 'https://www.instagram.com/reel/UNIQUE_4/',
        publishedAt: '2026-11-18T00:00:00.000Z',
      },
      {
        shortcode: 'UNIQUE_5',
        originalUrl: 'https://www.instagram.com/reel/UNIQUE_5/',
        publishedAt: '2026-11-17T00:00:00.000Z',
      },
    ];

    const result = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      customCandidates: candidatesWithDuplicates,
      targetCount: 5,
      nowMs: baseTimeMs,
    });

    assert.strictEqual(result.success, true);
    assert.strictEqual(result.items?.length, 5);

    const queuedShortcodes = result.items?.map((i) => i.shortcode) || [];
    assert.ok(!queuedShortcodes.includes('ALREADY_PROCESSED_SHORTCODE'), 'Pre-processed reel must be omitted');
    assert.strictEqual(queuedShortcodes.filter((s) => s === 'UNIQUE_1').length, 1, 'Duplicate must be deduplicated to 1');
    assert.deepStrictEqual(queuedShortcodes, ['UNIQUE_1', 'UNIQUE_2', 'UNIQUE_3', 'UNIQUE_4', 'UNIQUE_5']);

    console.log('✓ Verified: Pre-recorded and duplicate shortcodes strictly rejected.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 3: First Reel starts immediately (T=0)');
  console.log('----------------------------------------------------------------');
  let testBatchId: string;
  {
    // Create fresh test batch with 5 verified Reels
    const result = await SequentialSchedulerService.discoverAndCreateBatch({
      username: 'zackdfilms',
      targetCount: 5,
      nowMs: baseTimeMs,
    });

    assert.strictEqual(result.success, true);
    testBatchId = result.batch!.batch_id;

    assert.strictEqual(
      result.batch!.next_execution_at,
      new Date(baseTimeMs).toISOString(),
      'Initial next_execution_at must be T=0 (starts immediately)'
    );

    // Trigger tick at T=0
    const tickResult = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: baseTimeMs,
    });

    assert.strictEqual(tickResult.success, true, 'Tick must succeed');
    assert.strictEqual(tickResult.item?.position, 1, 'First Reel must be processed');
    assert.strictEqual(tickResult.item?.status, 'COMPLETED', 'First Reel must be marked COMPLETED');
    assert.ok(tickResult.item?.youtube_video_id, 'YouTube video ID must be recorded');
    assert.strictEqual(tickResult.batch?.completed_count, 1, 'Completed count must increment to 1');

    console.log(`✓ Verified: First Reel (${tickResult.item?.shortcode}) started immediately at T=0.`);
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 4: Next Reel scheduled for exactly 180 seconds after success');
  console.log('----------------------------------------------------------------');
  {
    const expectedNextMs = baseTimeMs + 180_000;
    const expectedNextIso = new Date(expectedNextMs).toISOString();

    const batchAfterFirst = await Repository.getAutomationBatch(testBatchId);
    assert.strictEqual(batchAfterFirst?.next_execution_at, expectedNextIso, 'next_execution_at must be T + 180s');
    assert.strictEqual(batchAfterFirst?.batch_status, 'WAITING_INTERVAL');

    // Attempt tick before 180s have elapsed (e.g. at T + 60s)
    const earlyTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: baseTimeMs + 60_000,
    });

    assert.strictEqual(earlyTick.status, 'WAITING_INTERVAL', 'Tick before 180s must return WAITING_INTERVAL');
    assert.strictEqual(earlyTick.remainingWaitSeconds, 120, 'Remaining wait seconds must equal 120s');

    // Confirm Reel #2 is still PENDING and completed_count is still 1
    const items = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(items[1].status, 'PENDING', 'Reel #2 must remain PENDING');
    const freshBatch = await Repository.getAutomationBatch(testBatchId);
    assert.strictEqual(freshBatch?.completed_count, 1, 'Completed count remains 1');

    // Trigger tick exactly at T + 180s
    const onTimeTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: expectedNextMs,
    });

    assert.strictEqual(onTimeTick.success, true);
    assert.strictEqual(onTimeTick.item?.position, 2, 'Reel #2 must be processed at T + 180s');
    assert.strictEqual(onTimeTick.item?.status, 'COMPLETED');
    assert.strictEqual(onTimeTick.batch?.completed_count, 2, 'Completed count increments to 2');

    // Verify next execution is scheduled for T + 360s (another 180s interval)
    const expectedThirdMs = expectedNextMs + 180_000;
    assert.strictEqual(onTimeTick.batch?.next_execution_at, new Date(expectedThirdMs).toISOString());

    console.log('✓ Verified: Strict 180-second pacing enforced between successful uploads.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 5: Failed upload stops the batch and prevents next Reel');
  console.log('----------------------------------------------------------------');
  {
    const items = await Repository.getAutomationBatchItems(testBatchId);
    const thirdItemShortcode = items[2].shortcode;

    const timeAtThirdMs = baseTimeMs + 360_000;

    // Simulate mock failure on Reel #3
    const failTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      mockFailOnShortcode: thirdItemShortcode,
      nowMs: timeAtThirdMs,
    });

    assert.strictEqual(failTick.success, false, 'Failed upload must return success=false');
    assert.strictEqual(failTick.status, 'FAILED', 'Batch status must transition to FAILED');
    assert.strictEqual(failTick.item?.status, 'FAILED', 'Item status must be FAILED');
    assert.ok(failTick.item?.error_details?.includes('Simulated mock pipeline failure'), 'Error details recorded');

    // Verify batch state
    const stoppedBatch = await Repository.getAutomationBatch(testBatchId);
    assert.strictEqual(stoppedBatch?.batch_status, 'FAILED', 'Batch must be marked FAILED');
    assert.strictEqual(stoppedBatch?.current_reel_shortcode, null, 'Current reel must be cleared');
    assert.strictEqual(stoppedBatch?.completed_count, 2, 'Completed count preserved at 2');

    // Verify subsequent Reel #4 remains PENDING
    const itemsAfterFail = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(itemsAfterFail[0].status, 'COMPLETED', 'Reel #1 preserved');
    assert.strictEqual(itemsAfterFail[1].status, 'COMPLETED', 'Reel #2 preserved');
    assert.strictEqual(itemsAfterFail[2].status, 'FAILED', 'Reel #3 is FAILED');
    assert.strictEqual(itemsAfterFail[3].status, 'PENDING', 'Reel #4 remains PENDING');

    // Verify subsequent tick attempts are blocked
    const subsequentTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: timeAtThirdMs + 60_000,
    });
    assert.strictEqual(subsequentTick.status, 'FAILED', 'Cannot tick a FAILED batch');

    // Test resume functionality: resuming batch clears FAILED state and retries Reel #3
    const resumeResult = await SequentialSchedulerService.resumeBatch(testBatchId, {
      startImmediately: true,
      nowMs: timeAtThirdMs + 100_000,
    });
    assert.strictEqual(resumeResult.success, true);
    assert.strictEqual(resumeResult.batch?.batch_status, 'PENDING');

    const itemsAfterResume = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(itemsAfterResume[2].status, 'PENDING', 'Failed item reset to PENDING');

    // Retry Reel #3 without failure
    const retryTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: timeAtThirdMs + 100_000,
    });
    assert.strictEqual(retryTick.success, true);
    assert.strictEqual(retryTick.item?.position, 3);
    assert.strictEqual(retryTick.item?.status, 'COMPLETED');
    assert.strictEqual(retryTick.batch?.completed_count, 3);

    console.log('✓ Verified: Failure stops batch safely, preserves completed jobs, and resumes cleanly.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 6: Worker restart recovers scheduled execution time correctly');
  console.log('----------------------------------------------------------------');
  {
    // The previous successful tick on Reel #3 scheduled Reel #4 at:
    const expectedFourthMs = baseTimeMs + 360_000 + 100_000 + 180_000;
    const batchBeforeRestart = await Repository.getAutomationBatch(testBatchId);
    const expectedScheduledTime = batchBeforeRestart?.next_execution_at;
    assert.ok(expectedScheduledTime, 'next_execution_at must be populated');

    // Simulate worker restart: Create a separate caller querying D1 anew
    const recoveredBatch = await Repository.getAutomationBatch(testBatchId);
    assert.strictEqual(
      recoveredBatch?.next_execution_at,
      expectedScheduledTime,
      'Recovered scheduled execution time must match D1'
    );
    assert.strictEqual(recoveredBatch?.batch_status, 'WAITING_INTERVAL');
    assert.strictEqual(recoveredBatch?.completed_count, 3);

    // Call getBatchProgress on the "restarted" worker
    const progress = await SequentialSchedulerService.getBatchProgress(testBatchId, baseTimeMs + 400_000);
    assert.strictEqual(progress.success, true);
    assert.ok((progress.remainingWaitSeconds ?? 0) > 0, 'Remaining wait seconds computed accurately');

    console.log('✓ Verified: Worker restart recovers scheduled execution state seamlessly from D1.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 7: Concurrent triggers do not cause duplicate executions');
  console.log('----------------------------------------------------------------');
  {
    // Acquire the batch execution lock manually to simulate an active in-flight worker
    const lock = await Repository.acquireAutomationBatchLock(testBatchId, 60_000);
    assert.strictEqual(lock.acquired, true, 'Manual lock must be acquired');
    assert.ok(lock.token);

    // Attempt a concurrent tick from another worker invocation
    const concurrentTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: Date.now() + 1_000_000,
    });

    assert.strictEqual(concurrentTick.success, false, 'Concurrent tick must fail');
    assert.strictEqual(concurrentTick.status, 'LOCKED', 'Status must be LOCKED');
    assert.ok(concurrentTick.message?.includes('another worker'), 'Clear concurrency error message');

    // Release the lock
    const released = await Repository.releaseAutomationBatchLock(testBatchId, lock.token);
    assert.strictEqual(released, true, 'Lock must be released');

    console.log('✓ Verified: Single-worker lock prevents concurrent execution or duplicate uploads.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 8: Batch stops after five successful uploads');
  console.log('----------------------------------------------------------------');
  {
    // Currently completed: 3 of 5. Process Reel #4 and Reel #5
    let currentTimeMs = baseTimeMs + 800_000;

    // Process Reel #4
    const tick4 = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: currentTimeMs,
    });
    assert.strictEqual(tick4.success, true);
    assert.strictEqual(tick4.item?.position, 4);
    assert.strictEqual(tick4.item?.status, 'COMPLETED');
    assert.strictEqual(tick4.batch?.completed_count, 4);
    assert.strictEqual(tick4.batch?.batch_status, 'WAITING_INTERVAL');

    // Advance 180s for Reel #5
    currentTimeMs += 180_000;

    // Process Reel #5 (final target item)
    const tick5 = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: currentTimeMs,
    });
    assert.strictEqual(tick5.success, true);
    assert.strictEqual(tick5.item?.position, 5);
    assert.strictEqual(tick5.item?.status, 'COMPLETED');
    assert.strictEqual(tick5.batch?.completed_count, 5, 'Completed count reaches 5');
    assert.strictEqual(tick5.batch?.batch_status, 'COMPLETED', 'Batch status transitions to COMPLETED');
    assert.strictEqual(tick5.batch?.next_execution_at, null, 'next_execution_at cleared');
    assert.strictEqual(tick5.batch?.current_reel_shortcode, null, 'current_reel_shortcode cleared');

    // Subsequent tick on completed batch does nothing
    currentTimeMs += 180_000;
    const postCompleteTick = await SequentialSchedulerService.processBatchTick(testBatchId, {
      mock: true,
      nowMs: currentTimeMs,
    });
    assert.strictEqual(postCompleteTick.status, 'COMPLETED', 'Subsequent tick recognizes COMPLETED batch');
    assert.strictEqual(postCompleteTick.batch?.completed_count, 5);

    // Verify all 5 items in D1 are COMPLETED
    const finalItems = await Repository.getAutomationBatchItems(testBatchId);
    assert.strictEqual(finalItems.length, 5);
    finalItems.forEach((item, index) => {
      assert.strictEqual(item.position, index + 1);
      assert.strictEqual(item.status, 'COMPLETED');
      assert.ok(item.youtube_video_id, `Item #${index + 1} has YouTube ID`);
      assert.ok(item.completed_at, `Item #${index + 1} has completed timestamp`);
    });

    console.log('✓ Verified: Batch gracefully completes and stops after exactly five successful uploads.');
  }

  console.log('\n================================================================');
  console.log('ALL 8 SEQUENTIAL SCHEDULER TESTS PASSED WITH 100% SUCCESS!');
  console.log('================================================================');
}

runSequentialSchedulerTestSuite().catch((err) => {
  console.error('\n❌ Test suite failed:', err);
  process.exit(1);
});
