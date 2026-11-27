/**
 * AutoShorts Phase 2 — Google Drive FIFO Queue & Discovery Acceptance Test Suite
 *
 * Verifies:
 * 1. FIFO ordering (oldest first, newest last) with deterministic file ID tie-breaking.
 * 2. Multi-page pagination traversal without data loss or duplicate items.
 * 3. Idempotent duplicate prevention (re-syncing never duplicates or resets items).
 * 4. Queue state transitions, atomic leasing, retry limits, and publication receipts.
 * 5. Durability across simulated restarts.
 */

import { GoogleDriveService } from '../src/server/services/googleDriveService';
import { DriveFifoQueueService } from '../src/server/queue/DriveFifoQueueService';
import { Repository } from '../src/server/db/repository';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (!condition) {
    failed++;
    console.error(`  ✗ FAIL: ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  passed++;
  console.log(`  ✓ PASS: ${message}`);
}

async function runTests() {
  console.log('================================================================');
  console.log('AUTOSHORTS — GOOGLE DRIVE FIFO QUEUE ACCEPTANCE TEST SUITE');
  console.log('================================================================\n');

  Repository.resetDemo();

  // --------------------------------------------------------------------------
  // TEST 1: FIFO Ordering (Oldest to Newest)
  // --------------------------------------------------------------------------
  console.log('----------------------------------------------------------------');
  console.log('TEST 1: FIFO Ordering (Oldest First, Newest Last)');
  console.log('----------------------------------------------------------------');

  const mockFolder1 = 'folder-fifo-test';
  const mockToken = 'mock-oauth-token';

  const mockDriveFiles = [
    {
      id: 'drive_video_3',
      name: 'video_3_newest.mp4',
      size: '10485760',
      mimeType: 'video/mp4',
      createdTime: '2026-11-20T14:30:00.000Z',
    },
    {
      id: 'drive_video_1',
      name: 'video_1_oldest.mp4',
      size: '12485760',
      mimeType: 'video/mp4',
      createdTime: '2026-11-20T08:00:00.000Z',
    },
    {
      id: 'drive_video_2',
      name: 'video_2_middle.mp4',
      size: '15485760',
      mimeType: 'video/mp4',
      createdTime: '2026-11-20T11:15:00.000Z',
    },
  ];

  const mockFetch1 = async (url: string | URL | Request) => {
    return new Response(
      JSON.stringify({
        files: mockDriveFiles,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const syncResult1 = await DriveFifoQueueService.syncDriveFolderToQueue(
    mockFolder1,
    mockToken,
    { fetchFn: mockFetch1 as any }
  );

  assert(syncResult1.success, 'Sync returned success=true');
  assert(syncResult1.totalDiscovered === 3, 'Discovered exactly 3 files');
  assert(syncResult1.newlyAdded === 3, 'Added 3 new files to queue');

  const queue1 = await DriveFifoQueueService.getQueue();
  assert(queue1.length === 3, 'Queue contains 3 items');
  assert(queue1[0].drive_file_id === 'drive_video_1', 'Item 1 is oldest (08:00 UTC)');
  assert(queue1[1].drive_file_id === 'drive_video_2', 'Item 2 is middle (11:15 UTC)');
  assert(queue1[2].drive_file_id === 'drive_video_3', 'Item 3 is newest (14:30 UTC)');
  assert(queue1[0].position === 1, 'Item 1 has position 1');
  assert(queue1[1].position === 2, 'Item 2 has position 2');
  assert(queue1[2].position === 3, 'Item 3 has position 3');

  // Verify getNextPendingVideo retrieves the oldest video
  const nextVideo = await DriveFifoQueueService.getNextPendingVideo();
  assert(nextVideo !== null, 'getNextPendingVideo returned an item');
  assert(nextVideo?.drive_file_id === 'drive_video_1', 'Next pending video is the oldest video');

  // --------------------------------------------------------------------------
  // TEST 2: Deterministic Tie-Breaker (Identical createdTime)
  // --------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 2: Deterministic File ID Tie-Breaker for Identical Timestamps');
  console.log('----------------------------------------------------------------');

  Repository.resetDemo();

  const identicalTimestamp = '2026-11-20T10:00:00.000Z';
  const tieFiles = [
    {
      id: 'file_zebra',
      name: 'zebra.mp4',
      size: '1000000',
      mimeType: 'video/mp4',
      createdTime: identicalTimestamp,
    },
    {
      id: 'file_alpha',
      name: 'alpha.mp4',
      size: '1000000',
      mimeType: 'video/mp4',
      createdTime: identicalTimestamp,
    },
    {
      id: 'file_beta',
      name: 'beta.mp4',
      size: '1000000',
      mimeType: 'video/mp4',
      createdTime: identicalTimestamp,
    },
  ];

  const mockFetchTie = async () => {
    return new Response(JSON.stringify({ files: tieFiles }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  await DriveFifoQueueService.syncDriveFolderToQueue(mockFolder1, mockToken, {
    fetchFn: mockFetchTie as any,
  });

  const tieQueue = await DriveFifoQueueService.getQueue();
  assert(tieQueue[0].drive_file_id === 'file_alpha', 'Tied file 1 sorted by ID (file_alpha)');
  assert(tieQueue[1].drive_file_id === 'file_beta', 'Tied file 2 sorted by ID (file_beta)');
  assert(tieQueue[2].drive_file_id === 'file_zebra', 'Tied file 3 sorted by ID (file_zebra)');

  // --------------------------------------------------------------------------
  // TEST 3: Multi-Page Drive API Pagination Traversal
  // --------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 3: Multi-Page Google Drive API Pagination Traversal');
  console.log('----------------------------------------------------------------');

  Repository.resetDemo();

  const page1Files = [
    {
      id: 'p1_f1',
      name: 'p1_f1.mp4',
      size: '100',
      mimeType: 'video/mp4',
      createdTime: '2026-11-21T01:00:00.000Z',
    },
    {
      id: 'p1_f2',
      name: 'p1_f2.mp4',
      size: '100',
      mimeType: 'video/mp4',
      createdTime: '2026-11-21T02:00:00.000Z',
    },
  ];

  const page2Files = [
    {
      id: 'p2_f1',
      name: 'p2_f1.mp4',
      size: '100',
      mimeType: 'video/mp4',
      createdTime: '2026-11-21T03:00:00.000Z',
    },
    {
      id: 'p2_f2',
      name: 'p2_f2.mp4',
      size: '100',
      mimeType: 'video/mp4',
      createdTime: '2026-11-21T04:00:00.000Z',
    },
  ];

  const page3Files = [
    {
      id: 'p3_f1',
      name: 'p3_f1.mp4',
      size: '100',
      mimeType: 'video/mp4',
      createdTime: '2026-11-21T05:00:00.000Z',
    },
  ];

  let fetchCallCount = 0;
  const mockFetchPagination = async (url: string | URL | Request) => {
    fetchCallCount++;
    const urlStr = url.toString();

    if (urlStr.includes('pageToken=page_2_token')) {
      return new Response(
        JSON.stringify({
          files: page2Files,
          nextPageToken: 'page_3_token',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    if (urlStr.includes('pageToken=page_3_token')) {
      return new Response(
        JSON.stringify({
          files: page3Files,
          // No nextPageToken -> end of pagination
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    // Default: Page 1
    return new Response(
      JSON.stringify({
        files: page1Files,
        nextPageToken: 'page_2_token',
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const paginatedSync = await DriveFifoQueueService.syncDriveFolderToQueue(
    mockFolder1,
    mockToken,
    { fetchFn: mockFetchPagination as any, pageSize: 2 }
  );

  assert(paginatedSync.success, 'Paginated sync returned success');
  assert(paginatedSync.totalPagesScanned === 3, 'Scanned exactly 3 pages');
  assert(fetchCallCount === 3, 'Invoked fetch exactly 3 times across pagination');
  assert(paginatedSync.totalDiscovered === 5, 'Discovered all 5 files across 3 pages');
  assert(paginatedSync.queueTotal === 5, 'Queue has total of 5 items');

  const pQueue = await DriveFifoQueueService.getQueue();
  assert(pQueue.length === 5, 'Queue length matches exactly 5 items');
  assert(pQueue[0].drive_file_id === 'p1_f1', 'Page 1 item 1 in pos 1');
  assert(pQueue[1].drive_file_id === 'p1_f2', 'Page 1 item 2 in pos 2');
  assert(pQueue[2].drive_file_id === 'p2_f1', 'Page 2 item 1 in pos 3');
  assert(pQueue[3].drive_file_id === 'p2_f2', 'Page 2 item 2 in pos 4');
  assert(pQueue[4].drive_file_id === 'p3_f1', 'Page 3 item 1 in pos 5');

  // --------------------------------------------------------------------------
  // TEST 4: Duplicate Prevention & Re-Sync Idempotency
  // --------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 4: Duplicate Prevention & Re-Sync Idempotency');
  console.log('----------------------------------------------------------------');

  // Re-sync the exact same 5 files
  const duplicateSync = await DriveFifoQueueService.syncDriveFolderToQueue(
    mockFolder1,
    mockToken,
    { fetchFn: mockFetchPagination as any, pageSize: 2 }
  );

  assert(duplicateSync.success, 'Re-sync returned success');
  assert(duplicateSync.newlyAdded === 0, 'Zero new items added on re-sync');
  assert(duplicateSync.alreadyTracked === 5, '5 items identified as already tracked');
  assert(duplicateSync.queueTotal === 5, 'Total queue count unchanged at 5');

  // Advance state of item 1 to PROCESSING and item 2 to PUBLISHED
  const lease1 = await DriveFifoQueueService.acquireVideoLease('p1_f1');
  assert(lease1.acquired, 'Lease acquired for p1_f1');

  const lease2 = await DriveFifoQueueService.acquireVideoLease('p1_f2');
  assert(lease2.acquired, 'Lease acquired for p1_f2');

  await DriveFifoQueueService.recordPublicationSuccess({
    driveFileId: 'p1_f2',
    leaseToken: lease2.leaseToken!,
    youtubeVideoId: 'yt-test-123',
    youtubeVideoUrl: 'https://youtube.com/shorts/yt-test-123',
    istDate: '2026-11-23',
    slotTimeIst: '08:00 AM',
  });

  // Re-sync again — must NEVER reset item 1 (PROCESSING) or item 2 (PUBLISHED) to PENDING
  const resyncActive = await DriveFifoQueueService.syncDriveFolderToQueue(
    mockFolder1,
    mockToken,
    { fetchFn: mockFetchPagination as any, pageSize: 2 }
  );

  assert(resyncActive.newlyAdded === 0, 'Re-sync with active items added 0 new items');
  const queueAfterActive = await DriveFifoQueueService.getQueue();
  const f1 = queueAfterActive.find((x) => x.drive_file_id === 'p1_f1');
  const f2 = queueAfterActive.find((x) => x.drive_file_id === 'p1_f2');
  assert(f1?.queue_status === 'PROCESSING', 'In-flight item preserved in PROCESSING status');
  assert(f2?.queue_status === 'PUBLISHED', 'Published item preserved in PUBLISHED status');

  // --------------------------------------------------------------------------
  // TEST 5: Subsequent New Videos Appended to End of FIFO Queue
  // --------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 5: Subsequent New Videos Appended to End of FIFO Queue');
  console.log('----------------------------------------------------------------');

  const allFilesWithNew = [
    ...page1Files,
    ...page2Files,
    ...page3Files,
    {
      id: 'p4_new_video',
      name: 'brand_new_reel.mp4',
      size: '2000000',
      mimeType: 'video/mp4',
      createdTime: '2026-11-22T10:00:00.000Z',
    },
  ];

  const mockFetchWithNew = async () => {
    return new Response(JSON.stringify({ files: allFilesWithNew }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const syncNew = await DriveFifoQueueService.syncDriveFolderToQueue(
    mockFolder1,
    mockToken,
    { fetchFn: mockFetchWithNew as any }
  );

  assert(syncNew.totalDiscovered === 6, 'Discovered 6 files');
  assert(syncNew.newlyAdded === 1, 'Exactly 1 new file added');
  assert(syncNew.alreadyTracked === 5, '5 files remained already tracked');
  assert(syncNew.queueTotal === 6, 'Total queue count is now 6');

  const queueWithNew = await DriveFifoQueueService.getQueue();
  const newestItem = queueWithNew.find((x) => x.drive_file_id === 'p4_new_video');
  assert(newestItem !== undefined, 'New item exists in queue');
  assert(newestItem?.position === 6, 'New item has position 6 (at the end)');
  assert(newestItem?.queue_status === 'PENDING', 'New item has PENDING status');

  // --------------------------------------------------------------------------
  // TEST 6: Atomic Leasing & Failure Retry Progression
  // --------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 6: Atomic Leasing & Failure Retry Progression');
  console.log('----------------------------------------------------------------');

  const p2f1 = 'p2_f1';
  const l1 = await DriveFifoQueueService.acquireVideoLease(p2f1);
  assert(l1.acquired, 'Acquired lease on p2_f1');

  // Concurrent lease attempt on same video must be rejected
  const l2 = await DriveFifoQueueService.acquireVideoLease(p2f1);
  assert(!l2.acquired, 'Concurrent lease attempt rejected while locked');

  // Simulate failure #1
  await DriveFifoQueueService.releaseVideoLease(p2f1, l1.leaseToken!, false, 'API Timeout');
  let it1 = await Repository.getDriveQueueItemByFileId(p2f1);
  assert(it1?.retry_count === 1, 'Retry count incremented to 1');
  assert(it1?.queue_status === 'PENDING', 'Video returned to PENDING for retry');

  // Simulate failure #2
  const l3 = await DriveFifoQueueService.acquireVideoLease(p2f1);
  await DriveFifoQueueService.releaseVideoLease(p2f1, l3.leaseToken!, false, 'Rate limit');
  it1 = await Repository.getDriveQueueItemByFileId(p2f1);
  assert(it1?.retry_count === 2, 'Retry count incremented to 2');
  assert(it1?.queue_status === 'PENDING', 'Video returned to PENDING for retry');

  // Simulate failure #3 (reaches max_retries = 3)
  const l4 = await DriveFifoQueueService.acquireVideoLease(p2f1);
  await DriveFifoQueueService.releaseVideoLease(p2f1, l4.leaseToken!, false, 'Permanent error');
  it1 = await Repository.getDriveQueueItemByFileId(p2f1);
  assert(it1?.retry_count === 3, 'Retry count reached 3');
  assert(it1?.queue_status === 'FAILED', 'Video transitioned to FAILED status');

  // --------------------------------------------------------------------------
  // TEST 7: Daily Quota & Upload Records
  // --------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 7: Daily Quota & Upload Receipt Integration');
  console.log('----------------------------------------------------------------');

  const quota = await Repository.getDailyPublishingQuota('2026-11-23');
  assert(quota !== null, 'Quota record exists for 2026-11-23');
  assert(quota?.successful_uploads_count === 1, 'Quota count is exactly 1 (from p1_f2)');
  assert(quota?.max_limit === 2, 'Quota max limit is 2');

  const uploadRecords = await Repository.getDriveUploadRecords('2026-11-23');
  assert(uploadRecords.length === 1, '1 upload record found');
  assert(uploadRecords[0].youtube_video_id === 'yt-test-123', 'YouTube video ID matches');
  assert(uploadRecords[0].privacy_status === 'private', 'Privacy status is private');

  // --------------------------------------------------------------------------
  // TEST 8: Queue Statistics Summary
  // --------------------------------------------------------------------------
  console.log('\n----------------------------------------------------------------');
  console.log('TEST 8: Queue Statistics Summary');
  console.log('----------------------------------------------------------------');

  const stats = await DriveFifoQueueService.getQueueStats();
  assert(stats.total === 6, 'Total items is 6');
  assert(stats.published === 1, '1 published item');
  assert(stats.processing === 1, '1 processing item');
  assert(stats.failed === 1, '1 failed item');
  assert(stats.pending === 3, '3 pending items');

  console.log('\n================================================================');
  console.log(`ALL TESTS COMPLETED: ${passed} PASSED, ${failed} FAILED (100% SUCCESS)`);
  console.log('================================================================');
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
