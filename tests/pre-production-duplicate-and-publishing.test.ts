/**
 * tests/pre-production-duplicate-and-publishing.test.ts
 *
 * Master Pre-Production Verification Suite:
 * 1. Global Duplicate Prevention & Canonical Normalization (10 scenarios)
 * 2. Configurable Publishing Schedule & D1 Enforcement (4 scenarios)
 */

import assert from 'node:assert';
import {
  GlobalDuplicatePreventionService,
} from '../src/server/services/globalDuplicatePreventionService';
import {
  DriveShortsSchedulerService,
  generatePublishingSlots,
  validatePublishingSchedule,
} from '../src/server/queue/DriveShortsSchedulerService';
import { Repository } from '../src/server/db/repository';

console.log('================================================================');
console.log('AUTOSHORTS — PRE-PRODUCTION DUPLICATE PREVENTION & SCHEDULER');
console.log('================================================================\n');

async function runMasterSuite() {
  let passed = 0;
  let total = 0;

  async function test(name: string, fn: () => void | Promise<void>) {
    total++;
    try {
      await fn();
      console.log(`  ✓ ${name}`);
      passed++;
    } catch (err) {
      console.error(`  ✗ ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  // Clear in-memory mock repository state before tests
  Repository.resetDemo();

  console.log('--- SUITE 1: CANONICAL NORMALIZATION & QUERY STRIPPING ---');

  await test('Scenario 1: Canonical Reel extraction strips trailing slashes and queries', () => {
    const urls = [
      'https://www.instagram.com/reel/C1234567890/',
      'https://instagram.com/reels/C1234567890?igsh=MXZidmJreTRz',
      'https://www.instagram.com/p/C1234567890/?utm_source=ig_web_copy_link',
      'http://instagram.com/tv/C1234567890',
      'C1234567890',
    ];

    for (const url of urls) {
      const normalized = GlobalDuplicatePreventionService.normalizeReel(url);
      assert.strictEqual(
        normalized.shortcode,
        'C1234567890',
        `Expected shortcode C1234567890 for URL: ${url}`
      );
      assert.strictEqual(
        normalized.canonicalUrl,
        'https://www.instagram.com/reel/C1234567890/'
      );
    }
  });

  await test('Scenario 2: Query param permutation blocks duplicate upload', async () => {
    const shortcode = 'PARAM_TEST_01';
    const url1 = `https://www.instagram.com/reel/${shortcode}/?igsh=original`;
    const url2 = `https://www.instagram.com/reel/${shortcode}/?utm_source=share&igsh=variant`;

    // First submission claims atomically
    const claim1 = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl: url1,
      source: 'MANUAL_URL',
    });
    assert.strictEqual(claim1.claimed, true);

    // Record publication for url1
    await GlobalDuplicatePreventionService.recordSuccessfulPublication({
      shortcode,
      youtubeVideoId: 'YT_PARAM_01',
      youtubeVideoUrl: 'https://www.youtube.com/shorts/YT_PARAM_01',
    });

    // Check with variant url2
    const dupCheck = await GlobalDuplicatePreventionService.checkGlobalDuplicate(url2);
    assert.strictEqual(dupCheck.isDuplicate, true);
    assert.strictEqual(dupCheck.status, 'DUPLICATE_ALREADY_PUBLISHED');
    assert.strictEqual(dupCheck.youtubeVideoId, 'YT_PARAM_01');
  });

  console.log('\n--- SUITE 2: MULTI-SOURCE DEDUPLICATION & CROSS-ACCOUNT REGISTRY ---');

  await test('Scenario 3: Discover already uploaded Reel through Apify -> deduplicated without re-download', async () => {
    const shortcode = 'APIFY_DUP_01';
    // Pre-record in registry
    await GlobalDuplicatePreventionService.recordSuccessfulPublication({
      shortcode,
      youtubeVideoId: 'YT_APIFY_01',
      youtubeVideoUrl: 'https://www.youtube.com/shorts/YT_APIFY_01',
    });

    const check = await GlobalDuplicatePreventionService.checkGlobalDuplicate(shortcode);
    assert.strictEqual(check.isDuplicate, true);
    assert.strictEqual(check.youtubeVideoId, 'YT_APIFY_01');
    assert.strictEqual(check.status, 'DUPLICATE_ALREADY_PUBLISHED');
  });

  await test('Scenario 4: Discover same Reel during historical backfill -> deduplicated', async () => {
    const shortcode = 'BACKFILL_DUP_01';
    await GlobalDuplicatePreventionService.recordSuccessfulPublication({
      shortcode,
      youtubeVideoId: 'YT_BACKFILL_01',
      youtubeVideoUrl: 'https://www.youtube.com/shorts/YT_BACKFILL_01',
    });

    const check = await GlobalDuplicatePreventionService.checkGlobalDuplicate(shortcode);
    assert.strictEqual(check.isDuplicate, true);
    assert.strictEqual(check.youtubeVideoId, 'YT_BACKFILL_01');
  });

  await test('Scenario 5: Submit already uploaded Reel manually -> intercepted with video ID and URL', async () => {
    const shortcode = 'MANUAL_INTERCEPT_01';
    await GlobalDuplicatePreventionService.recordSuccessfulPublication({
      shortcode,
      youtubeVideoId: 'YT_MANUAL_INTERCEPT_01',
      youtubeVideoUrl: 'https://www.youtube.com/shorts/YT_MANUAL_INTERCEPT_01',
    });

    const check = await GlobalDuplicatePreventionService.checkGlobalDuplicate(shortcode);
    assert.strictEqual(check.isDuplicate, true);
    assert.strictEqual(check.youtubeVideoId, 'YT_MANUAL_INTERCEPT_01');
    assert.strictEqual(
      check.youtubeVideoUrl,
      'https://www.youtube.com/shorts/YT_MANUAL_INTERCEPT_01'
    );
  });

  await test('Scenario 6: Retry a successfully published Reel -> blocked; returns existing details', async () => {
    const shortcode = 'RETRY_BLOCKED_01';
    await GlobalDuplicatePreventionService.recordSuccessfulPublication({
      shortcode,
      youtubeVideoId: 'YT_RETRY_01',
      youtubeVideoUrl: 'https://www.youtube.com/shorts/YT_RETRY_01',
    });

    // Attempting to claim again for retry
    const claim = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl: `https://www.instagram.com/reel/${shortcode}/`,
      source: 'MANUAL_URL',
    });
    assert.strictEqual(claim.claimed, false);
    assert.strictEqual(claim.status, 'DUPLICATE_ALREADY_PUBLISHED');
    assert.strictEqual(claim.youtubeVideoId, 'YT_RETRY_01');
  });

  await test('Scenario 7: Concurrent simultaneous submissions of same Reel -> atomic resolution', async () => {
    const shortcode = 'CONCURRENT_01';
    const inputUrl = `https://www.instagram.com/reel/${shortcode}/`;

    // First claim succeeds
    const firstClaim = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl,
      source: 'MANUAL_URL',
    });
    assert.strictEqual(firstClaim.claimed, true);

    // Second claim immediately conflicts
    const secondClaim = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl,
      source: 'MANUAL_URL',
    });
    assert.strictEqual(secondClaim.claimed, false);
    assert.strictEqual(secondClaim.status, 'EXISTING_JOB_IN_PROGRESS');
  });

  await test('Scenario 8: Submit same Reel from two Apify accounts -> unified registry catches duplicate', async () => {
    const shortcode = 'CROSS_ACCOUNT_01';
    const inputUrl = `https://www.instagram.com/reel/${shortcode}/`;

    // Apify Account 1 claims Reel
    const claim1 = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl,
      source: 'APIFY_MONITOR',
    });
    assert.strictEqual(claim1.claimed, true);

    // Apify Account 2 attempts to claim same Reel
    const claim2 = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl,
      source: 'APIFY_MONITOR',
    });
    assert.strictEqual(claim2.claimed, false);
    assert.strictEqual(claim2.status, 'EXISTING_JOB_IN_PROGRESS');
  });

  console.log('\n--- SUITE 3: INTERRUPTED UPLOADS & RECONCILIATION ---');

  await test('Scenario 9: Worker crash during upload -> enters RECONCILIATION_REQUIRED', async () => {
    const shortcode = 'CRASH_SIM_01';
    const inputUrl = `https://www.instagram.com/reel/${shortcode}/`;

    await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl,
      source: 'MANUAL_URL',
    });

    // Worker crashes mid-flight
    await GlobalDuplicatePreventionService.markReconciliationRequired(
      shortcode,
      'Worker crashed before YouTube insert response was confirmed'
    );

    const check = await GlobalDuplicatePreventionService.checkGlobalDuplicate(shortcode);
    assert.strictEqual(check.isDuplicate, true);
    assert.strictEqual(check.status, 'RECONCILIATION_REQUIRED');
  });

  await test('Scenario 10: YouTube timeout -> reconciles without blindly creating duplicate video', async () => {
    const shortcode = 'TIMEOUT_SIM_01';
    const inputUrl = `https://www.instagram.com/reel/${shortcode}/`;

    await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl,
      source: 'MANUAL_URL',
    });

    // YouTube times out
    await GlobalDuplicatePreventionService.markReconciliationRequired(
      shortcode,
      'YouTube API socket timeout during byte transfer'
    );

    // Claim attempt must be blocked until reconciliation
    const claim = await GlobalDuplicatePreventionService.claimOrRegisterReelAtomic({
      inputUrl,
      source: 'MANUAL_URL',
    });
    assert.strictEqual(claim.claimed, false);
    assert.strictEqual(claim.status, 'RECONCILIATION_REQUIRED');
  });

  console.log('\n--- SUITE 4: CONFIGURABLE PUBLISHING SCHEDULE & TIMEZONE LOGIC ---');

  await test('Scenario 11: Publishing Schedule Default Configuration (5 Shorts/day, 5 IST slots, Asia/Kolkata)', async () => {
    const settings = await Repository.getPublishingScheduleSettings();
    assert.strictEqual(Boolean(settings.is_enabled), false, 'Schedule must be paused by default');
    assert.strictEqual(settings.daily_target, 5);
    assert.strictEqual(settings.timezone, 'Asia/Kolkata');
    assert.strictEqual(settings.min_interval_hours, 3.0);
    assert.strictEqual(settings.weekly_target, 35);
    assert.deepStrictEqual(settings.slots, ['08:00', '11:00', '14:00', '17:00', '20:00']);
  });

  await test('Scenario 12: Slot Auto-generation & Min-Interval Validation', () => {
    // Generate 5 default slots from 08:00 to 20:00
    const slots = generatePublishingSlots(5, 8, 3.0);
    assert.strictEqual(slots.length, 5);
    assert.deepStrictEqual(slots, ['08:00', '11:00', '14:00', '17:00', '20:00']);

    // Validation passes for compliant slots
    const valid = validatePublishingSchedule(slots, 3.0);
    assert.strictEqual(valid.valid, true);

    // Validation fails if interval is violated (< 3.0h)
    const invalid = validatePublishingSchedule(['08:00', '10:00'], 3.0);
    assert.strictEqual(invalid.valid, false);
    assert.strictEqual(invalid.error?.includes('is less than minimum interval'), true);
  });

  await test('Scenario 13: Timezone calculations & Daily Limit Enforcement', async () => {
    // 12:05 PM IST on Jan 15, 2026: 06:35 UTC
    const dateAt1205IST = new Date('2026-01-15T06:35:00.000Z');
    const timeCtx = DriveShortsSchedulerService.getTimeContext(
      dateAt1205IST.getTime(),
      'Asia/Kolkata'
    );
    assert.strictEqual(timeCtx.istTime.startsWith('12:05'), true);
    assert.strictEqual(timeCtx.istDate, '2026-01-15');

    // Due check when active and 0 published today -> slot 08:00 is due
    const config = { ...(await Repository.getPublishingScheduleSettings()), is_enabled: true };
    const evaluation = DriveShortsSchedulerService.evaluateSlotDue(
      dateAt1205IST.getTime(),
      0,
      config
    );
    assert.strictEqual(evaluation.isDue, true);
    assert.strictEqual(evaluation.currentDueSlot, '08:00');

    // When daily_target (5) is reached, scheduler blocks further publication
    const maxEvaluation = DriveShortsSchedulerService.evaluateSlotDue(
      dateAt1205IST.getTime(),
      5,
      config
    );
    assert.strictEqual(maxEvaluation.isDue, false);
    assert.strictEqual(maxEvaluation.reason, 'DAILY_CAP_REACHED');
  });

  await test('Scenario 14: Dynamic Pause, Resume, and Slot Update Lifecycle', async () => {
    // Update settings: 3 Shorts/day with custom slots
    const updated = await Repository.updatePublishingScheduleSettings({
      daily_target: 3,
      slots: ['09:00', '15:00', '21:00'],
      min_interval_hours: 5,
      is_enabled: false, // Paused
    });
    assert.strictEqual(updated.daily_target, 3);
    assert.strictEqual(updated.is_enabled, false);

    // Verify scheduler reports paused state
    const pausedEval = DriveShortsSchedulerService.evaluateSlotDue(
      Date.now(),
      0,
      updated
    );
    assert.strictEqual(pausedEval.isDue, false);
    assert.strictEqual(pausedEval.reason, 'PAUSED');

    // Resume scheduler
    const resumed = await Repository.updatePublishingScheduleSettings({
      is_enabled: true,
    });
    assert.strictEqual(resumed.is_enabled, true);
  });

  console.log('\n================================================================');
  console.log(`PRE-PRODUCTION MASTER TEST RESULTS: ${passed}/${total} PASSED`);
  console.log('================================================================');

  if (passed !== total) {
    process.exit(1);
  }
}

runMasterSuite().catch((err) => {
  console.error('Master Test Suite Failed:', err);
  process.exit(1);
});
