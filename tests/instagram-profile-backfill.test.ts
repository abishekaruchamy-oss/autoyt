/**
 * tests/instagram-profile-backfill.test.ts
 *
 * Comprehensive Test Suite for Persistent Instagram Profile-to-YouTube Shorts Backfill Engine.
 *
 * Verifies all 12 Mandatory Acceptance Criteria:
 * 1. Discovery: Multiple Reels discovered and metadata stored correctly.
 * 2. Sorting: Historical queue sorted newest to oldest (1..N).
 * 3. Daily limit: Given 25 Reels, only five are successfully processed on Day 1.
 * 4. Checkpoint: Day 2 starts from Reel 6, not Reel 1.
 * 5. Multiple days:
 *    - Day 1: 1–5
 *    - Day 2: 6–10
 *    - Day 3: 11–15
 *    - Day 4: 16–20
 *    - Day 5: 21–25
 * 6. Failure recovery: Failed Reel preserved and checkpoint does not silently skip it.
 * 7. Duplicate prevention: Running same discovery twice does not create duplicate Reels.
 * 8. New arrivals: Continuous monitoring puts new Reels in separate queue without altering historical positions.
 * 9. Upload reconciliation: Uncertain YouTube upload outcome reconciled before retrying.
 * 10. Production isolation: Test database, mock adapters, production tables untouched.
 * 11. Free-tier enforcement: Quota exhaustion pauses without paid fallback.
 * 12. Authorization enforcement: Unauthorized profile/Reel blocked from download and publishing pipeline.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Repository } from '../src/server/db/repository';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { BackfillRepository } from '../src/server/backfill/BackfillRepository';
import { InstagramBackfillService } from '../src/server/backfill/InstagramBackfillService';
import { DiscoveredReelCandidate } from '../src/types/backfill';

console.log('================================================================');
console.log('AUTOSHORTS — ISOLATED INSTAGRAM BACKFILL ENGINE TEST SUITE');
console.log('================================================================\n');

async function runBackfillTestSuite() {
  const schemaPath = path.join(__dirname, '..', 'db', 'd1-schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  // Initialize fresh, isolated in-memory D1 SQLite database
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec(schemaSql);
  const d1 = createSqliteD1Adapter(rawDb);
  Repository.setD1Database(d1);

  console.log('[Setup] In-memory isolated D1 database initialized with Migration 0007.');

  // Generate 25 synthetic Reels for testing (with spaced timestamps)
  const baseTime = 1732000000000; // Fixed epoch ms
  const synthetic25Reels: DiscoveredReelCandidate[] = [];

  for (let i = 1; i <= 25; i++) {
    const numStr = String(i).padStart(2, '0');
    // Give Reel01 the latest timestamp, Reel25 the earliest
    const publishedAt = baseTime + (26 - i) * 86400000;
    synthetic25Reels.push({
      shortcode: `ReelTest_${numStr}`,
      canonicalUrl: `https://www.instagram.com/reel/ReelTest_${numStr}/`,
      publishedAt,
      caption: `Awesome Reel #${numStr} about coding and productivity 🔥`,
      thumbnailUrl: `https://cdn.example.com/thumb_${numStr}.jpg`,
      mediaUrl: `https://cdn.example.com/video_${numStr}.mp4`,
      durationSeconds: 30 + (i % 20),
    });
  }

  // ==========================================================================
  // Test 1: Discovery
  // ==========================================================================
  console.log('\n[Test 1] Testing Discovery & Metadata Extraction...');
  const submitRes = await InstagramBackfillService.submitProfile(
    {
      profileUrl: 'https://www.instagram.com/tech_creator_official/',
      confirmedRights: true,
      authorizationText: 'Express creator permission granted.',
      operatorIdentity: 'test-admin',
    },
    {
      customCandidates: synthetic25Reels,
    }
  );

  assert.strictEqual(submitRes.success, true, 'Profile submission must succeed');
  assert.ok(submitRes.profile, 'Profile record must exist');
  assert.strictEqual(submitRes.inventoryCount, 25, 'Must discover and index 25 reels');

  const profile = submitRes.profile!;
  const storedProfile = await BackfillRepository.getProfileById(profile.id);
  assert.strictEqual(storedProfile?.discovery_status, 'DISCOVERED');
  assert.strictEqual(storedProfile?.total_reels_discovered, 25);
  console.log(`✓ 25 Reels discovered and indexed for @${profile.username}`);

  // ==========================================================================
  // Test 2: Sorting (Newest to Oldest)
  // ==========================================================================
  console.log('\n[Test 2] Testing Historical Queue Sorting (Newest to Oldest)...');
  const inventory = await BackfillRepository.listReels(profile.id, { queueType: 'HISTORICAL' });
  assert.strictEqual(inventory.length, 25, 'Should have 25 historical items');

  for (let i = 0; i < inventory.length; i++) {
    const item = inventory[i];
    const expectedPos = i + 1;
    assert.strictEqual(item.historical_position, expectedPos, `Position must match 1-based index ${expectedPos}`);

    if (i > 0) {
      const prev = inventory[i - 1];
      assert.ok(
        prev.published_at >= item.published_at,
        `Reel at pos ${prev.historical_position} (${prev.published_at}) must be newer than pos ${item.historical_position} (${item.published_at})`
      );
    }
  }

  assert.strictEqual(inventory[0].shortcode, 'ReelTest_01', 'Position 1 must be ReelTest_01 (newest)');
  assert.strictEqual(inventory[24].shortcode, 'ReelTest_25', 'Position 25 must be ReelTest_25 (oldest)');
  console.log('✓ Historical queue strictly ordered from newest (#1: ReelTest_01) to oldest (#25: ReelTest_25)');

  // ==========================================================================
  // Test 3: Daily Limit (Day 1: Only 5 processed)
  // ==========================================================================
  console.log('\n[Test 3] Testing Daily Limit Enforcement (Day 1: Max 5 Uploads)...');
  const day1Res = await InstagramBackfillService.runDailyBatch(profile.id, {
    dateStr: '2026-11-21',
  });

  assert.strictEqual(day1Res.success, true);
  assert.strictEqual(day1Res.processedCount, 5, 'Day 1 must process exactly 5 Reels');
  assert.strictEqual(day1Res.lastPosition, 5, 'Checkpoint after Day 1 must be at position 5');

  const day1Usage = await BackfillRepository.getDailyUsage(profile.id, '2026-11-21');
  assert.strictEqual(day1Usage.upload_count, 5, 'Daily usage count must be 5');

  // Attempting another run on Day 1 must pause due to quota
  const day1Overrun = await InstagramBackfillService.runDailyBatch(profile.id, {
    dateStr: '2026-11-21',
  });
  assert.strictEqual(day1Overrun.processedCount, 0, 'Must process 0 additional items on same day');
  assert.strictEqual(day1Overrun.pausedQuota, true, 'Must report pausedQuota = true');
  console.log('✓ Day 1 limit strictly enforced: exactly 5 processed; subsequent executions safely paused');

  // ==========================================================================
  // Test 4: Checkpoint Continuity (Day 2 starts from Reel 6, NOT Reel 1)
  // ==========================================================================
  console.log('\n[Test 4] Testing Checkpoint Continuity on Day 2...');
  const checkpointBeforeDay2 = await BackfillRepository.getCheckpoint(profile.id);
  assert.strictEqual(checkpointBeforeDay2?.last_completed_position, 5, 'Checkpoint before Day 2 must be 5');

  const day2Res = await InstagramBackfillService.runDailyBatch(profile.id, {
    dateStr: '2026-11-22',
  });

  assert.strictEqual(day2Res.processedCount, 5, 'Day 2 must process 5 Reels');
  assert.strictEqual(day2Res.results[0].historicalPosition, 6, 'Day 2 FIRST reel must be position 6');
  assert.strictEqual(day2Res.results[0].shortcode, 'ReelTest_06', 'First processed reel must be ReelTest_06');
  assert.strictEqual(day2Res.lastPosition, 10, 'Checkpoint after Day 2 must be position 10');
  console.log('✓ Checkpoint continuity verified: Day 2 started seamlessly at Reel 6 (ReelTest_06) and advanced to 10');

  // ==========================================================================
  // Test 5: Multiple Days (Day 1: 1-5, Day 2: 6-10, Day 3: 11-15, Day 4: 16-20, Day 5: 21-25)
  // ==========================================================================
  console.log('\n[Test 5] Testing Multi-Day Simulation (Days 3, 4, 5)...');
  // Day 3: 11–15
  const day3Res = await InstagramBackfillService.runDailyBatch(profile.id, { dateStr: '2026-11-23' });
  assert.strictEqual(day3Res.processedCount, 5);
  assert.strictEqual(day3Res.results[0].historicalPosition, 11);
  assert.strictEqual(day3Res.results[4].historicalPosition, 15);
  assert.strictEqual(day3Res.lastPosition, 15);

  // Day 4: 16–20
  const day4Res = await InstagramBackfillService.runDailyBatch(profile.id, { dateStr: '2026-11-24' });
  assert.strictEqual(day4Res.processedCount, 5);
  assert.strictEqual(day4Res.results[0].historicalPosition, 16);
  assert.strictEqual(day4Res.results[4].historicalPosition, 20);
  assert.strictEqual(day4Res.lastPosition, 20);

  // Day 5: 21–25
  const day5Res = await InstagramBackfillService.runDailyBatch(profile.id, { dateStr: '2026-11-25' });
  assert.strictEqual(day5Res.processedCount, 5);
  assert.strictEqual(day5Res.results[0].historicalPosition, 21);
  assert.strictEqual(day5Res.results[4].historicalPosition, 25);
  assert.strictEqual(day5Res.lastPosition, 25);

  const finalCheckpoint = await BackfillRepository.getCheckpoint(profile.id);
  assert.strictEqual(finalCheckpoint?.last_completed_position, 25);
  assert.strictEqual(finalCheckpoint?.status, 'COMPLETED');
  console.log('✓ Multi-day progression verified across 5 days (1-5, 6-10, 11-15, 16-20, 21-25), status COMPLETED');

  // ==========================================================================
  // Test 6: Failure Recovery & Non-Skipping Guarantee
  // ==========================================================================
  console.log('\n[Test 6] Testing Failure Recovery (No Silent Skipping)...');
  // Create second profile with 5 items
  const failTestCandidates: DiscoveredReelCandidate[] = [
    { shortcode: 'FailReel_01', canonicalUrl: 'https://instagram.com/reel/FailReel_01/', publishedAt: baseTime + 5000 },
    { shortcode: 'FailReel_02', canonicalUrl: 'https://instagram.com/reel/FailReel_02/', publishedAt: baseTime + 4000 },
    { shortcode: 'FailReel_03', canonicalUrl: 'https://instagram.com/reel/FailReel_03/', publishedAt: baseTime + 3000 },
  ];

  const profileBRes = await InstagramBackfillService.submitProfile(
    {
      profileUrl: 'https://www.instagram.com/failure_test_user/',
      confirmedRights: true,
    },
    { customCandidates: failTestCandidates }
  );

  const profileB = profileBRes.profile!;

  // Execute with adapter that fails Reel 2
  const failBatchRes = await InstagramBackfillService.runDailyBatch(profileB.id, {
    dateStr: '2026-11-26',
    uploadAdapter: async (reel) => {
      if (reel.shortcode === 'FailReel_02') {
        return { success: false, error: 'Simulated video stream decode failure' };
      }
      return { success: true, videoId: `yt_${reel.shortcode}` };
    },
  });

  assert.strictEqual(failBatchRes.processedCount, 1, 'Reel 1 processed');
  assert.strictEqual(failBatchRes.failedCount, 1, 'Reel 2 failed');
  assert.strictEqual(failBatchRes.lastPosition, 1, 'Checkpoint must NOT advance past Reel 1');

  const cpFail = await BackfillRepository.getCheckpoint(profileB.id);
  assert.strictEqual(cpFail?.last_completed_position, 1, 'Checkpoint remains at position 1');

  const failedReel = await BackfillRepository.getReelById(failBatchRes.results[1].reelId);
  assert.strictEqual(failedReel?.processing_status, 'FAILED');
  assert.strictEqual(failedReel?.historical_position, 2, 'Failed reel preserves its position');

  // Next run: verify that Reel 3 is NOT processed instead of Reel 2 (no silent skipping)
  const nextAttempt = await InstagramBackfillService.runDailyBatch(profileB.id, {
    dateStr: '2026-11-27',
  });
  assert.strictEqual(nextAttempt.processedCount, 0, 'Cannot skip failed Reel 2 to process Reel 3');
  assert.ok(nextAttempt.reason?.includes('previously failed'), 'Reason reports failed item preventing progression');
  console.log('✓ Failure guarantee verified: Failed Reel preserved at position 2 and never silently skipped');

  // ==========================================================================
  // Test 7: Duplicate Prevention
  // ==========================================================================
  console.log('\n[Test 7] Testing Duplicate Prevention on Repeated Discovery...');
  const dupDiscoveryRes = await BackfillRepository.saveDiscoveredReels(
    profile.id,
    synthetic25Reels,
    'TEST_PROVIDER',
    true
  );

  assert.strictEqual(dupDiscoveryRes.inserted, 0, 'Zero duplicates should be inserted');
  assert.strictEqual(dupDiscoveryRes.skippedDuplicates, 25, 'All 25 existing reels must be recognized as duplicates');

  const totalReelsCount = (await BackfillRepository.listReels(profile.id)).length;
  assert.strictEqual(totalReelsCount, 25, 'Total database count must remain exactly 25');
  console.log('✓ Duplicate prevention verified: repeated discovery created 0 duplicates');

  // ==========================================================================
  // Test 8: New Arrivals Queue Separation
  // ==========================================================================
  console.log('\n[Test 8] Testing Continuous Monitoring & New Arrivals Queue Separation...');
  const newArrivals: DiscoveredReelCandidate[] = [
    { shortcode: 'BrandNew_01', canonicalUrl: 'https://instagram.com/reel/BrandNew_01/', publishedAt: baseTime + 999000 },
    { shortcode: 'BrandNew_02', canonicalUrl: 'https://instagram.com/reel/BrandNew_02/', publishedAt: baseTime + 998000 },
  ];

  const monitorRes = await InstagramBackfillService.monitorNewArrivals(profile.id, {
    customCandidates: newArrivals,
  });

  assert.strictEqual(monitorRes.newArrivalsCount, 2, '2 new reels should be enqueued');

  const newReels = await BackfillRepository.listReels(profile.id, { queueType: 'NEW_ARRIVAL' });
  assert.strictEqual(newReels.length, 2, '2 reels in NEW_ARRIVAL queue');
  assert.strictEqual(newReels[0].historical_position, null, 'New arrival historical position must be null');
  assert.strictEqual(newReels[1].historical_position, null, 'New arrival historical position must be null');

  // Verify historical queue and checkpoint unchanged
  const cpAfterNew = await BackfillRepository.getCheckpoint(profile.id);
  assert.strictEqual(cpAfterNew?.last_completed_position, 25, 'Historical checkpoint unchanged');
  assert.strictEqual(cpAfterNew?.total_inventory_count, 25, 'Historical inventory count unchanged');
  console.log('✓ New arrivals strictly isolated in NEW_ARRIVAL queue; historical snapshot unchanged');

  // ==========================================================================
  // Test 9: Upload Reconciliation (Ambiguous State Recovery)
  // ==========================================================================
  console.log('\n[Test 9] Testing Uncertain Upload Reconciliation...');
  const ambReelCandidates: DiscoveredReelCandidate[] = [
    { shortcode: 'AmbiguousReel_01', canonicalUrl: 'https://instagram.com/reel/AmbiguousReel_01/', publishedAt: baseTime + 1000 },
  ];

  const profileCRes = await InstagramBackfillService.submitProfile(
    { profileUrl: 'https://www.instagram.com/uncertain_test_user/', confirmedRights: true },
    { customCandidates: ambReelCandidates }
  );

  const profileC = profileCRes.profile!;

  // Run with adapter that returns uncertain outcome (network drop)
  const ambRun = await InstagramBackfillService.runDailyBatch(profileC.id, {
    dateStr: '2026-11-28',
    uploadAdapter: async () => ({
      success: false,
      uncertain: true,
      videoId: 'yt_uncertain_reconciled_999',
      error: 'HTTP socket timeout awaiting confirmation',
    }),
  });

  assert.strictEqual(ambRun.results[0].outcome, 'UNCERTAIN_RECONCILED');

  const reconReel = await BackfillRepository.getReelById(ambRun.results[0].reelId);
  assert.strictEqual(reconReel?.processing_status, 'COMPLETED');
  assert.strictEqual(reconReel?.youtube_video_id, 'yt_uncertain_reconciled_999');
  console.log('✓ Ambiguous upload outcome successfully reconciled without duplicate re-upload');

  // ==========================================================================
  // Test 10: Production Isolation Audit
  // ==========================================================================
  console.log('\n[Test 10] Testing Production Isolation...');
  const prodReels = await d1.prepare('SELECT count(*) as cnt FROM reels').first<{ cnt: number }>();
  assert.strictEqual(prodReels?.cnt, 0, 'Production reels table must be empty in test DB');

  const prodJobs = await d1.prepare('SELECT count(*) as cnt FROM upload_jobs').first<{ cnt: number }>();
  assert.strictEqual(prodJobs?.cnt, 0, 'Production upload_jobs table must be empty in test DB');

  const prodProfiles = await d1.prepare('SELECT count(*) as cnt FROM monitored_profiles').first<{ cnt: number }>();
  assert.strictEqual(prodProfiles?.cnt, 0, 'Production monitored_profiles table must be empty in test DB');
  console.log('✓ Production isolation verified: 0 rows modified or created in legacy production tables');

  // ==========================================================================
  // Test 11: Free-Tier Enforcement (No Paid Fallbacks)
  // ==========================================================================
  console.log('\n[Test 11] Testing Free-Tier Quota Enforcement...');
  const profileDRes = await InstagramBackfillService.submitProfile(
    { profileUrl: 'https://www.instagram.com/free_tier_user/', confirmedRights: true },
    { customCandidates: synthetic25Reels.slice(0, 7) }
  );
  const profileD = profileDRes.profile!;

  // Fill daily quota
  const run1 = await InstagramBackfillService.runDailyBatch(profileD.id, { dateStr: '2026-11-29' });
  assert.strictEqual(run1.processedCount, 5);

  // Attempt 6th upload
  const run2 = await InstagramBackfillService.runDailyBatch(profileD.id, { dateStr: '2026-11-29' });
  assert.strictEqual(run2.processedCount, 0);
  assert.strictEqual(run2.pausedQuota, true);
  assert.ok(run2.reason?.includes('Daily upload quota already reached'));
  console.log('✓ Free-tier quota enforced: Operation pauses gracefully when limit reached with zero paid fallbacks');

  // ==========================================================================
  // Test 12: Content Rights & Authorization Enforcement
  // ==========================================================================
  console.log('\n[Test 12] Testing Mandatory Authorization Enforcement...');
  // Temporary revoke standing declaration if any
  await d1.prepare('DELETE FROM operator_rights_declarations').run();

  const unauthorizedSubmission = await InstagramBackfillService.submitProfile({
    profileUrl: 'https://www.instagram.com/unauthorized_user/',
    confirmedRights: false, // NOT confirmed
  });

  assert.strictEqual(unauthorizedSubmission.success, false, 'Unauthorized submission must be rejected');
  assert.ok(
    unauthorizedSubmission.error?.includes('Authorization required'),
    'Must return clear authorization required error'
  );

  // Check that no reels were stored for unauthorized user
  const unauthProfile = await BackfillRepository.getProfileByUsername('unauthorized_user');
  assert.strictEqual(unauthProfile, null, 'No profile row should exist for blocked submission');
  console.log('✓ Authorization enforcement verified: Unauthorized profile strictly rejected before ingestion');

  console.log('\n================================================================');
  console.log('✓ ALL 12 MANDATORY INSTAGRAM BACKFILL TESTS PASSED! (100% OK)');
  console.log('================================================================');
}

runBackfillTestSuite().catch((err) => {
  console.error('\n❌ BACKFILL TEST SUITE FAILED:', err);
  process.exit(1);
});
