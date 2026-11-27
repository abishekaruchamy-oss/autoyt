/**
 * tests/old-videos-manager-and-shared-queue.test.ts
 *
 * Verifies Phase 8, 9, 10 & 11: Old Videos Manager, Strategy Dispatch,
 * Shared Publishing Queue, and Existing AI/YouTube Pipeline Handoff.
 */

import assert from 'node:assert';
import { Repository } from '../src/server/db/repository';
import { OldVideosManagerService } from '../src/server/services/oldVideosManagerService';
import { DriveShortsPipeline } from '../src/server/pipeline/DriveShortsPipeline';
import { MasterReel } from '../src/types';

async function runOldVideosManagerTests() {
  console.log('\n================================================================');
  console.log('🧪 AUTOSHORTS: OLD VIDEOS MANAGER & SHARED QUEUE TESTS');
  console.log('================================================================\n');

  Repository.resetDemo();

  // 1. Initial Settings Verification
  console.log('[Test 1] Initial Settings:');
  const settings = await OldVideosManagerService.getSettings();
  assert.strictEqual(settings.is_historical_publishing_enabled, false);
  assert.strictEqual(settings.publishing_strategy, 'OLDEST_FIRST');
  console.log('  ✓ Default settings verified: Historical publishing paused by default.');

  // 2. Populate Sample Archived Master Reels
  console.log('\n[Test 2] Staging Archived Reels (New vs Historical):');
  const reelNew: MasterReel = {
    id: 'reel_new_1',
    shortcode: 'code_new_1',
    source_username: 'zackdfilms',
    canonical_url: 'https://www.instagram.com/reel/code_new_1/',
    drive_file_id: 'drive_file_new_1',
    original_published_at: '2026-11-23T12:00:00.000Z',
    discovery_workflow: 'NEW_REEL_MONITOR',
    acquisition_status: 'ARCHIVED',
    publishing_status: 'PENDING',
    rights_confirmed: true,
    retry_count: 0,
    max_retries: 3,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const reelOld1: MasterReel = {
    id: 'reel_old_1',
    shortcode: 'code_old_1',
    source_username: 'zackdfilms',
    canonical_url: 'https://www.instagram.com/reel/code_old_1/',
    drive_file_id: 'drive_file_old_1',
    original_published_at: '2025-01-15T08:00:00.000Z', // Very old
    discovery_workflow: 'HISTORICAL_BACKFILL',
    acquisition_status: 'ARCHIVED',
    publishing_status: 'PENDING',
    rights_confirmed: true,
    retry_count: 0,
    max_retries: 3,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const reelOld2: MasterReel = {
    id: 'reel_old_2',
    shortcode: 'code_old_2',
    source_username: 'zackdfilms',
    canonical_url: 'https://www.instagram.com/reel/code_old_2/',
    drive_file_id: 'drive_file_old_2',
    original_published_at: '2025-06-20T08:00:00.000Z', // Moderately old
    discovery_workflow: 'HISTORICAL_BACKFILL',
    acquisition_status: 'ARCHIVED',
    publishing_status: 'PENDING',
    rights_confirmed: true,
    retry_count: 0,
    max_retries: 3,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await Repository.addMasterReel(reelNew);
  await Repository.addMasterReel(reelOld1);
  await Repository.addMasterReel(reelOld2);

  console.log('  ✓ Staged 1 new Reel (2026) and 2 historical Reels (2025).');

  // 3. Selection when Historical Publishing is PAUSED
  console.log('\n[Test 3] Candidate Selection with Historical Publishing PAUSED:');
  const selectedWhilePaused = await OldVideosManagerService.selectNextPublishingCandidate();
  assert.strictEqual(selectedWhilePaused?.shortcode, 'code_new_1', 'Must strictly select new arrival reel');
  console.log(`  ✓ Correctly selected new arrival reel: ${selectedWhilePaused?.shortcode}`);

  // 4. Enable Historical Publishing & Test OLDEST_FIRST
  console.log('\n[Test 4] Candidate Selection with OLDEST_FIRST:');
  await OldVideosManagerService.updateSettings({
    is_historical_publishing_enabled: true,
    publishing_strategy: 'OLDEST_FIRST',
  });

  const selectedOldest = await OldVideosManagerService.selectNextPublishingCandidate();
  assert.strictEqual(selectedOldest?.shortcode, 'code_old_1', 'Must select oldest reel (Jan 2025)');
  console.log(`  ✓ OLDEST_FIRST selected: ${selectedOldest?.shortcode} (published ${selectedOldest?.original_published_at})`);

  // 5. Test NEWEST_FIRST
  console.log('\n[Test 5] Candidate Selection with NEWEST_FIRST:');
  await OldVideosManagerService.updateSettings({
    publishing_strategy: 'NEWEST_FIRST',
  });

  const selectedNewest = await OldVideosManagerService.selectNextPublishingCandidate();
  assert.strictEqual(selectedNewest?.shortcode, 'code_new_1', 'Must select newest reel (Nov 2026)');
  console.log(`  ✓ NEWEST_FIRST selected: ${selectedNewest?.shortcode} (published ${selectedNewest?.original_published_at})`);

  // 6. Test Date-Range Filtering
  console.log('\n[Test 6] Date Range Filtering:');
  await OldVideosManagerService.updateSettings({
    publishing_strategy: 'OLDEST_FIRST',
    date_range_start: '2025-05-01',
    date_range_end: '2025-12-31',
  });

  const selectedFiltered = await OldVideosManagerService.selectNextPublishingCandidate();
  assert.strictEqual(selectedFiltered?.shortcode, 'code_old_2', 'Must select code_old_2 (June 2025)');
  console.log(`  ✓ Date range filter selected: ${selectedFiltered?.shortcode}`);

  // 7. End-to-End Publication Handoff to Shared Pipeline
  console.log('\n[Test 7] Publishing Execution Handoff:');
  // Enable global publishing schedule explicitly (paused by default after security hardening)
  await Repository.updatePublishingScheduleSettings({ is_enabled: true });
  // Mock DriveShortsPipeline.publishVideo
  const originalPublishVideo = DriveShortsPipeline.publishVideo;
  DriveShortsPipeline.publishVideo = async (queueItem: any) => ({
    success: true,
    driveFileId: queueItem.drive_file_id,
    youtubeVideoId: 'dQw4w9WgXcQ',
    youtubeVideoUrl: 'https://youtube.com/shorts/dQw4w9WgXcQ',
    privacyStatus: 'private',
  });

  const publishResult = await OldVideosManagerService.publishNextVideo({
    nowMs: Date.UTC(2027, 0, 15, 6, 35, 0), // 2027-01-15 12:05 IST (isolated from mockData dates)
  });
  assert.strictEqual(publishResult.success, true);
  assert.strictEqual(publishResult.shortcode, 'code_old_2');
  assert.strictEqual(publishResult.youtubeVideoId, 'dQw4w9WgXcQ');

  const publishedRecord = await Repository.getMasterReelByShortcode('code_old_2');
  assert.strictEqual(publishedRecord?.publishing_status, 'PUBLISHED');
  assert.strictEqual(publishedRecord?.youtube_video_id, 'dQw4w9WgXcQ');
  console.log(`  ✓ Video published and status updated to PUBLISHED (YouTube ID: ${publishResult.youtubeVideoId})`);

  // 8. Verify Dashboard Summary
  console.log('\n[Test 8] Dashboard Metrics Summary:');
  const summary = await OldVideosManagerService.getDashboardSummary();
  assert.strictEqual(summary.discoveredCount, 3);
  assert.strictEqual(summary.archivedCount, 3);
  assert.strictEqual(summary.publishedCount, 1);
  assert.strictEqual(summary.readyToPublishCount, 2);
  assert.strictEqual(summary.remainingBacklogCount, 1); // reelOld1 remains unpublished
  console.log(`  ✓ Summary metrics verified: Published: ${summary.publishedCount}, Ready: ${summary.readyToPublishCount}, Backlog: ${summary.remainingBacklogCount}`);

  // Restore mock
  DriveShortsPipeline.publishVideo = originalPublishVideo;

  console.log('\n================================================================');
  console.log('🎉 ALL OLD VIDEOS MANAGER & SHARED QUEUE TESTS PASSED');
  console.log('================================================================\n');
}

runOldVideosManagerTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
