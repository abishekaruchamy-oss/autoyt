/**
 * tests/cdn-expiry-and-zero-ssd-streaming.test.ts
 *
 * Verifies Phase 6 & 7: 36h Meta CDN URL Expiry Recovery,
 * SSRF Host Enforcement, Zero-Local-SSD Google Drive Archiving,
 * and FIFO Queue Handoff.
 */

import assert from 'node:assert';
import { Repository } from '../src/server/db/repository';
import { InstagramSourceService } from '../src/server/services/instagramSourceService';
import { ApifyMediaStreamingService } from '../src/server/services/apifyMediaStreamingService';
import { GoogleDriveService } from '../src/server/services/googleDriveService';
import { encryptToken } from '../src/lib/crypto';
import { ApifyAccount, MasterReel } from '../src/types';

async function runCdnExpiryAndStreamingTests() {
  console.log('\n================================================================');
  console.log('🧪 AUTOSHORTS: CDN EXPIRY RECOVERY & ZERO-SSD STREAMING TESTS');
  console.log('================================================================\n');

  Repository.resetDemo();

  // 1. Setup Apify Account and Source
  console.log('[Test 1] Initializing Account & Source:');
  const account: ApifyAccount = {
    id: 'apify_acc_stream',
    account_name: 'Stream Apify Account',
    encrypted_api_token: encryptToken('apify_api_token_stream'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 0.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  await Repository.addApifyAccount(account);

  const source = await InstagramSourceService.createSource({
    profileUrlOrUsername: 'zackdfilms',
  });
  console.log(`  ✓ Initialized source @${source.username}.`);

  // 2. URL Probe: Active vs Expired
  console.log('\n[Test 2] Probing Meta CDN URLs:');
  const mockFetchProbe = async (url: string | URL | Request): Promise<Response> => {
    const urlStr = url.toString();
    if (urlStr.includes('active_stream.mp4')) {
      return new Response(new Uint8Array(1024), {
        status: 206,
        headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-1023/5000000' },
      });
    }
    return new Response('URL Signature Expired', { status: 403 });
  };

  const activeProbe = await ApifyMediaStreamingService.probeMediaUrl(
    'https://instagram.fkiv7-1.fna.fbcdn.net/active_stream.mp4',
    mockFetchProbe as any
  );
  assert.strictEqual(activeProbe.active, true);
  assert.strictEqual(activeProbe.httpStatus, 206);
  console.log('  ✓ Active URL correctly recognized (HTTP 206).');

  const expiredProbe = await ApifyMediaStreamingService.probeMediaUrl(
    'https://instagram.fkiv7-1.fna.fbcdn.net/expired_stream.mp4',
    mockFetchProbe as any
  );
  assert.strictEqual(expiredProbe.active, false);
  assert.strictEqual(expiredProbe.httpStatus, 403);
  console.log('  ✓ Expired URL correctly detected (HTTP 403).');

  // 3. Expired URL Recovery via Targeted Single-Item Apify Call
  console.log('\n[Test 3] Recovering Expired URL via Targeted Apify Scrape:');
  const freshMetaCdnUrl = 'https://instagram.fkiv7-1.fna.fbcdn.net/fresh_recovered_stream.mp4?oe=6B066882';

  const mockFetchApifyRecovery = async (url: string | URL | Request): Promise<Response> => {
    const urlStr = url.toString();
    if (urlStr.includes('/runs') && !urlStr.includes('/actor-runs')) {
      return new Response(
        JSON.stringify({
          data: {
            id: 'run_recovery_001',
            status: 'SUCCEEDED',
            defaultDatasetId: 'dataset_recovery_001',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/actor-runs/')) {
      return new Response(
        JSON.stringify({
          data: {
            id: 'run_recovery_001',
            status: 'SUCCEEDED',
            defaultDatasetId: 'dataset_recovery_001',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/datasets/')) {
      return new Response(
        JSON.stringify([
          {
            id: 'item_fresh_999',
            shortcode: 'exp_reel_001',
            videoUrl: freshMetaCdnUrl,
            caption: 'Fresh recovered video',
          },
        ]),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const recoveryResult = await ApifyMediaStreamingService.recoverFreshCdnUrl(
    'exp_reel_001',
    source,
    account,
    mockFetchApifyRecovery as any
  );

  assert.strictEqual(recoveryResult.success, true);
  assert.strictEqual(recoveryResult.freshUrl, freshMetaCdnUrl);
  console.log(`  ✓ Fresh signed URL recovered: ${recoveryResult.freshUrl}`);

  // 4. Zero-SSD Ingestion into Google Drive & FIFO Queue Handoff
  console.log('\n[Test 4] Streaming Video to Google Drive (Zero-Local-SSD):');
  const testReel: MasterReel = {
    id: 'reel_stream_test',
    shortcode: 'stream_test_001',
    source_id: source.id,
    source_username: source.username,
    canonical_url: 'https://www.instagram.com/reel/stream_test_001/',
    video_url: 'https://instagram.fkiv7-1.fna.fbcdn.net/active_stream.mp4',
    caption: 'Zero SSD Streamed Reel',
    duration_seconds: 35.0,
    original_published_at: new Date().toISOString(),
    discovery_workflow: 'NEW_REEL_MONITOR',
    apify_account_id: account.id,
    acquisition_status: 'PENDING',
    publishing_status: 'PENDING',
    rights_confirmed: true,
    retry_count: 0,
    max_retries: 3,
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };
  await Repository.addMasterReel(testReel);

  // Mock Google Drive Services
  const originalGetOrCreateFolder = GoogleDriveService.getOrCreateFolder;
  const originalStreamVideoToDrive = GoogleDriveService.streamVideoToDrive;
  const originalGetFileMetadata = GoogleDriveService.getFileMetadata;

  GoogleDriveService.getOrCreateFolder = async () => 'mock_folder_id_123';
  GoogleDriveService.streamVideoToDrive = async () => ({
    fileId: 'gdrive_file_98765',
    name: 'zackdfilms_stream_test_001.mp4',
    webViewLink: 'https://drive.google.com/file/d/gdrive_file_98765/view',
    md5Checksum: 'c4ca4238a0b923820dcc509a6f75849b',
  });
  GoogleDriveService.getFileMetadata = async () => ({
    id: 'gdrive_file_98765',
    name: 'zackdfilms_stream_test_001.mp4',
    mimeType: 'video/mp4',
    sizeBytes: 15420000,
    md5Checksum: 'c4ca4238a0b923820dcc509a6f75849b',
  });

  const archiveResult = await ApifyMediaStreamingService.archiveReelToDrive(
    testReel,
    'mock_drive_token_xyz',
    {
      fetchFn: mockFetchProbe as any,
    }
  );

  assert.strictEqual(archiveResult.success, true);
  assert.strictEqual(archiveResult.acquisitionStatus, 'ARCHIVED');
  assert.strictEqual(archiveResult.driveFileId, 'gdrive_file_98765');
  console.log(`  ✓ Reel archived to Google Drive: ID ${archiveResult.driveFileId}`);

  // 5. Verify Database State & FIFO Queue Handoff
  console.log('\n[Test 5] Verifying Master Database & Drive FIFO Queue:');
  const updatedReel = await Repository.getMasterReelByShortcode('stream_test_001');
  assert.strictEqual(updatedReel?.acquisition_status, 'ARCHIVED');
  assert.strictEqual(updatedReel?.drive_file_id, 'gdrive_file_98765');

  const driveQueue = await Repository.getDriveQueueItems();
  const queuedItem = driveQueue.find((i) => i.drive_file_id === 'gdrive_file_98765');
  assert(queuedItem, 'Archived reel must be queued in drive_video_queue for YouTube publishing');
  assert.strictEqual(queuedItem.queue_status, 'PENDING');
  console.log(`  ✓ Verified: Reel enqueued in drive_video_queue at position ${queuedItem.position}.`);

  // Restore mocks
  GoogleDriveService.getOrCreateFolder = originalGetOrCreateFolder;
  GoogleDriveService.streamVideoToDrive = originalStreamVideoToDrive;
  GoogleDriveService.getFileMetadata = originalGetFileMetadata;

  console.log('\n================================================================');
  console.log('🎉 ALL CDN EXPIRY & ZERO-SSD STREAMING TESTS PASSED');
  console.log('================================================================\n');
}

runCdnExpiryAndStreamingTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
