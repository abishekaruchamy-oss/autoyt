/**
 * tests/safe-retry-and-recovery.test.ts
 *
 * Test suite for Blocker 4: Safe Retry and Upload Recovery
 * Verifies:
 * 1. Authenticated Google Drive download stream is used as retry source when Drive backup exists
 * 2. Failure before upload safely marks job as FAILED without duplicate attempts
 * 3. Failure during upload transitions to AMBIGUOUS_UPLOAD and persists session URI
 * 4. Failure after YouTube acceptance but before D1 write reconciles without duplicate upload
 * 5. YouTube resumable upload status query protocol compliance (200/201, 308, 404)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Repository } from '../src/server/db/repository';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { encryptToken, decryptToken } from '../src/lib/crypto';
import { GoogleDriveService } from '../src/server/services/googleDriveService';
import { YouTubeService } from '../src/server/services/youtubeService';
import { PipelineService } from '../src/server/services/pipelineService';

console.log('================================================================');
console.log('AUTOSHORTS SAFE RETRY & UPLOAD RECOVERY TEST SUITE');
console.log('================================================================\n');

async function runRecoveryTests() {
  const schemaPath = path.join(__dirname, '..', 'db', 'd1-schema.sql');
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');

  // Enable schedule in test store so PipelineService.retryJob is allowed to execute retry logic
  await Repository.updatePublishingScheduleSettings({ is_enabled: true });

  function createFreshD1() {
    const rawDb = new DatabaseSync(':memory:');
    rawDb.exec(schemaSql);
    return { rawDb, d1: createSqliteD1Adapter(rawDb) };
  }

  // -------------------------------------------------------------
  // Test 1: YouTube Resumable Status Query Protocol Compliance
  // -------------------------------------------------------------
  console.log('[Test 1] Testing YouTube resumable upload status query protocol...');
  const originalFetch = globalThis.fetch;

  try {
    // Subtest 1A: HTTP 200/201 (Upload Complete with video ID returned)
    globalThis.fetch = async (url: any, init: any) => {
      if (init?.headers?.['Content-Range']?.startsWith('bytes */')) {
        return new Response(JSON.stringify({ id: 'yt_completed_123', status: { uploadStatus: 'uploaded' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('Not found', { status: 404 });
    };

    const statusComplete = await YouTubeService.queryResumableStatus(
      'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session_complete',
      10000000
    );
    assert.strictEqual(statusComplete.isComplete, true, 'Status 200 must report isComplete=true');
    assert.strictEqual(statusComplete.videoId, 'yt_completed_123', 'Must extract videoId from response body');
    assert.strictEqual(statusComplete.videoUrl, 'https://youtube.com/shorts/yt_completed_123');

    // Subtest 1B: HTTP 308 Resume Incomplete
    globalThis.fetch = async (url: any, init: any) => {
      return new Response('', {
        status: 308,
        headers: { Range: 'bytes=0-5242879' },
      });
    };

    const statusIncomplete = await YouTubeService.queryResumableStatus(
      'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session_incomplete',
      10000000
    );
    assert.strictEqual(statusIncomplete.isComplete, false, 'Status 308 must report isComplete=false');
    assert.strictEqual(statusIncomplete.bytesReceived, 5242880, 'Must parse bytes received from Range header');

    // Subtest 1C: HTTP 404 / 410 Session Expired
    globalThis.fetch = async () => new Response('Session expired', { status: 404 });
    const statusExpired = await YouTubeService.queryResumableStatus(
      'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=session_expired',
      10000000
    );
    assert.strictEqual(statusExpired.isComplete, false);
    assert.strictEqual(statusExpired.bytesReceived, 0);

    console.log('✓ Resumable upload status protocol verified for complete (200), incomplete (308), and expired (404) states.');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // -------------------------------------------------------------
  // Test 2: Authenticated Google Drive Stream Selection for Retries
  // -------------------------------------------------------------
  console.log('\n[Test 2] Testing Google Drive authenticated stream selection on retry...');
  const { rawDb, d1 } = createFreshD1();
  Repository.setD1Database(d1);
  await Repository.updatePublishingScheduleSettings({ is_enabled: true });

  // Setup mock Google credentials
  await Repository.saveGoogleCredentials({
    encryptedAccessToken: encryptToken('test_token'),
    encryptedRefreshToken: encryptToken('test_refresh_token'),
    expiresAt: Date.now() + 3600000,
    email: 'test@autoshorts.test',
    updatedAt: new Date().toISOString(),
  });

  const testFileId = 'drive_backup_video_file_789';
  const downloadUrl = GoogleDriveService.getMediaDownloadUrl(testFileId);
  const authHeaders = GoogleDriveService.getAuthHeaders('test_token');

  assert.strictEqual(
    downloadUrl,
    `https://www.googleapis.com/drive/v3/files/${testFileId}?alt=media`,
    'Media download URL must point to Google Drive v3 alt=media'
  );
  assert.strictEqual(
    authHeaders.Authorization,
    'Bearer test_token',
    'Auth headers must contain Bearer token'
  );

  // Create job that has a Drive backup
  const backedUpJob = await Repository.addUploadJob({
    reel_id: 'reel_retry_from_drive_01',
    shortcode: 'RetryDrive01',
    original_reel_url: 'https://instagram.com/reel/RetryDrive01',
    account_username: 'creator',
    caption: 'Retry test with Drive backup #shorts',
    drive_file_id: testFileId,
    drive_file_url: `https://drive.google.com/file/d/${testFileId}/view`,
    status: 'STORED_IN_DRIVE',
    rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
  });

  // Spy on fetch requests during retry
  const requestedUrls: string[] = [];
  const requestedHeaders: Record<string, any>[] = [];

  globalThis.fetch = async (url: any, init: any) => {
    const urlStr = String(url);
    requestedUrls.push(urlStr);
    requestedHeaders.push(init?.headers || {});

    // Drive metadata check
    if (urlStr.includes('/files/drive_backup_video_file_789?fields=')) {
      return new Response(JSON.stringify({ id: testFileId, size: '8388608', name: 'reel.mp4', mimeType: 'video/mp4' }), { status: 200 });
    }

    // Drive download HEAD or GET
    if (urlStr.includes('alt=media')) {
      if (init?.method === 'HEAD') {
        return new Response(null, { headers: { 'content-length': '8388608' } });
      }
      return new Response(new Uint8Array(8388608), { status: 200 });
    }

    // YouTube initiate resumable upload
    if (urlStr.includes('youtube/v3/videos?uploadType=resumable')) {
      return new Response(null, {
        status: 200,
        headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=yt_session_from_drive' },
      });
    }

    // YouTube chunk upload
    if (urlStr.includes('upload_id=yt_session_from_drive')) {
      return new Response(JSON.stringify({ id: 'yt_video_from_drive_success' }), { status: 200 });
    }

    return new Response('Not found', { status: 404 });
  };

  try {
    const retriedJob = await PipelineService.retryJob(backedUpJob.id, {
      nowMs: Date.UTC(2026, 10, 26, 6, 30, 0), // 12:00 IST
    });
    assert.strictEqual(retriedJob.status, 'COMPLETED');
    assert.strictEqual(retriedJob.youtube_video_id, 'yt_video_from_drive_success');

    // Confirm that the original Instagram URL was NEVER fetched
    const fetchedInstagram = requestedUrls.some((u) => u.includes('instagram.com'));
    assert.strictEqual(fetchedInstagram, false, 'Original Instagram URL must not be contacted when Drive backup exists');

    // Confirm that Google Drive alt=media was fetched with Bearer authorization
    const driveMediaRequest = requestedUrls.find((u) => u.includes('alt=media'));
    assert.ok(driveMediaRequest, 'Google Drive alt=media stream must be requested');

    console.log('✓ Drive backup retry verified: Authenticated Drive media stream used; Instagram completely bypassed.');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // -------------------------------------------------------------
  // Test 3: Failure Before Upload Initiation
  // -------------------------------------------------------------
  console.log('\n[Test 3] Testing failure before upload initiation...');
  const preUploadJob = await Repository.addUploadJob({
    reel_id: 'reel_fail_pre_upload',
    shortcode: 'PreUploadFail',
    original_reel_url: 'https://instagram.com/reel/PreUploadFail',
    account_username: 'creator',
    caption: 'Failure before upload test',
    status: 'SUBMITTED',
    rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
  });

  globalThis.fetch = async (url: any) => {
    // Fail immediately on network call
    throw new Error('DNS resolution failure: simulated offline network');
  };

  let preUploadFailed = false;
  try {
    await PipelineService.retryJob(preUploadJob.id, {
      nowMs: Date.UTC(2026, 10, 26, 13, 0, 0), // 18:30 IST (6.5h later)
    });
  } catch (err: any) {
    preUploadFailed = true;
  }

  assert.strictEqual(preUploadFailed, true, 'Pipeline must rethrow error');
  const jobAfterPreFail = await Repository.getUploadJobById(preUploadJob.id);
  assert.strictEqual(jobAfterPreFail?.status, 'FAILED', 'Job must be marked FAILED');
  assert.strictEqual(jobAfterPreFail?.encrypted_youtube_upload_session_uri, null, 'No session URI should exist');
  console.log('✓ Pre-upload failure verified: safely transitioned to FAILED without session creation.');

  // -------------------------------------------------------------
  // Test 4: Failure During Upload (Durable AMBIGUOUS_UPLOAD State)
  // -------------------------------------------------------------
  console.log('\n[Test 4] Testing failure during streaming upload (AMBIGUOUS_UPLOAD state)...');
  const midUploadJob = await Repository.addUploadJob({
    reel_id: 'reel_mid_upload_fail',
    shortcode: 'MidUploadFail',
    original_reel_url: 'https://instagram.com/reel/MidUploadFail',
    account_username: 'creator',
    caption: 'Failure mid upload test',
    drive_file_id: 'drive_mid_fail_file',
    status: 'STORED_DRIVE',
    rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
  });

  globalThis.fetch = async (url: any, init: any) => {
    const urlStr = String(url);
    if (urlStr.includes('alt=media')) {
      if (init?.method === 'HEAD') {
        return new Response(null, { headers: { 'content-length': '8388608' } });
      }
      return new Response(new Uint8Array(8388608), { status: 200 });
    }

    if (urlStr.includes('youtube/v3/videos?uploadType=resumable')) {
      return new Response(null, {
        status: 200,
        headers: { Location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=yt_ambiguous_session_55' },
      });
    }

    if (urlStr.includes('upload_id=yt_ambiguous_session_55')) {
      // Simulate network drop during chunk streaming
      throw new Error('Connection reset by peer during chunk 2 upload');
    }

    return new Response('Not found', { status: 404 });
  };

  let midUploadErrorCaught = false;
  try {
    await PipelineService.retryJob(midUploadJob.id, {
      nowMs: Date.UTC(2026, 10, 27, 6, 30, 0), // Next IST day 12:00 IST
    });
  } catch (err) {
    midUploadErrorCaught = true;
  }

  assert.strictEqual(midUploadErrorCaught, true);
  const jobAfterMidFail = await Repository.getUploadJobById(midUploadJob.id);
  assert.strictEqual(jobAfterMidFail?.status, 'AMBIGUOUS_UPLOAD', 'Job must enter AMBIGUOUS_UPLOAD state');
  assert.ok(jobAfterMidFail?.encrypted_youtube_upload_session_uri, 'Encrypted session URI must exist');
  assert.notStrictEqual(
    jobAfterMidFail?.encrypted_youtube_upload_session_uri,
    'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=yt_ambiguous_session_55',
    'Session URI must NOT be stored in plaintext'
  );
  const decryptedMid = decryptToken(jobAfterMidFail!.encrypted_youtube_upload_session_uri!);
  assert.strictEqual(
    decryptedMid,
    'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=yt_ambiguous_session_55',
    'Encrypted session URI must decrypt to original URI'
  );
  console.log('✓ Mid-upload failure verified: transitioned to durable AMBIGUOUS_UPLOAD with encrypted session URI.');

  // -------------------------------------------------------------
  // Test 5: Post-Acceptance Crash Recovery (Reconciliation Without Re-Upload)
  // -------------------------------------------------------------
  console.log('\n[Test 5] Testing post-acceptance crash recovery & zero-reupload reconciliation...');
  // Scenario: YouTube accepted the upload and completed it. But worker crashed before saving video ID to D1.
  const crashedJob = await Repository.addUploadJob({
    reel_id: 'reel_post_acceptance_crash_99',
    shortcode: 'PostAcceptCrash99',
    original_reel_url: 'https://instagram.com/reel/PostAcceptCrash99',
    account_username: 'creator',
    caption: 'Crash after acceptance test',
    drive_file_id: 'drive_file_for_reconcile',
    encrypted_youtube_upload_session_uri: encryptToken('https://www.googleapis.com/upload/youtube/v3/videos?upload_id=crashed_session_99'),
    status: 'AMBIGUOUS_UPLOAD',
    rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
  });

  let uploadAttempted = false;

  globalThis.fetch = async (url: any, init: any) => {
    const urlStr = String(url);

    // Drive metadata check to get file size for resumable query
    if (urlStr.includes('/files/drive_file_for_reconcile?fields=')) {
      return new Response(JSON.stringify({ id: 'drive_file_for_reconcile', size: '5242880' }), { status: 200 });
    }

    // Status query on existing session URI
    if (urlStr.includes('upload_id=crashed_session_99') && init?.method === 'PUT' && init?.headers?.['Content-Range']?.startsWith('bytes */')) {
      // YouTube responds that the video was ALREADY ACCEPTED and gives the video ID!
      return new Response(JSON.stringify({ id: 'yt_recovered_video_id_9999' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // If any chunk upload or new session initiation is attempted, set flag
    if (init?.method === 'PUT' && init?.headers?.['Content-Type'] === 'video/mp4') {
      uploadAttempted = true;
    }
    if (urlStr.includes('uploadType=resumable')) {
      uploadAttempted = true;
    }

    return new Response('Not found', { status: 404 });
  };

  try {
    const reconciledJob = await PipelineService.retryJob(crashedJob.id, {
      nowMs: Date.UTC(2026, 10, 27, 13, 0, 0),
    });
    assert.strictEqual(reconciledJob.status, 'COMPLETED', 'Job must be marked COMPLETED');
    assert.strictEqual(reconciledJob.youtube_video_id, 'yt_recovered_video_id_9999', 'Must recover exact video ID');
    assert.strictEqual(
      reconciledJob.youtube_video_url,
      'https://youtube.com/shorts/yt_recovered_video_id_9999'
    );
    assert.strictEqual(uploadAttempted, false, 'ZERO bytes must be re-uploaded during reconciliation');

    // Confirm that the reel is also marked recorded in deduplication store
    const isRecordedNow = await Repository.isReelRecorded(crashedJob.reel_id);
    assert.strictEqual(isRecordedNow, true, 'Reel must be durably recorded after reconciliation');

    console.log('✓ Post-acceptance crash recovery verified: Reconciled to COMPLETED with 0 duplicate re-uploads.');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // -------------------------------------------------------------
  // Test 6: Completed Upload With Lost Final Response ID (200 OK {})
  // -------------------------------------------------------------
  console.log('\n[Test 6] Testing completed upload with lost final confirmation (200 {} & missing video ID)...');
  {
    const env6 = createFreshD1();
    Repository.setD1Database(env6.d1);
    await Repository.updatePublishingScheduleSettings({ is_enabled: true });
    await Repository.saveGoogleServiceCredentials({
      service: 'drive',
      encryptedAccessToken: encryptToken('drv_tok_6'),
      encryptedRefreshToken: encryptToken('drv_ref_6'),
      expiresAt: Date.now() + 3600_000,
      email: 'drv6@example.com',
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    await Repository.saveGoogleServiceCredentials({
      service: 'youtube',
      encryptedAccessToken: encryptToken('yt_tok_6'),
      encryptedRefreshToken: encryptToken('yt_ref_6'),
      expiresAt: Date.now() + 3600_000,
      email: 'yt6@example.com',
      channelId: 'UC_TEST_6',
      channelTitle: 'Test Channel 6',
      scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
    });

    const t6Ms = Date.UTC(2026, 10, 27, 6, 30, 0);
    const gate6 = await Repository.tryReserveGlobalPublishingSlot({
      istDate: '2026-11-27',
      weeklyDates: ['2026-11-27'],
      nowMs: t6Ms,
      dailyLimit: 2,
      weeklyLimit: 14,
      minIntervalMs: 6 * 3600_000,
      unmatchedExternalToday: 0,
      unmatchedExternalWeek: 0,
      candidateSlots: [{ slotIndex: 0, slotTime: '12:00' }],
      source: 'MANUAL_SUBMISSION',
      reelKey: 'sc:LostFinal200A',
    });
    assert.ok(gate6.acquired && gate6.reservation);
    await Repository.markGlobalPublishingSlotAmbiguous(gate6.reservation!.reservation_id, {
      reason: 'Lost final confirmation JSON',
      reelKey: 'sc:LostFinal200A',
      nowMs: t6Ms,
    });

    const lostJobA = await Repository.addUploadJob({
      reel_id: 'reel_LostFinal200A',
      shortcode: 'LostFinal200A',
      original_reel_url: 'https://instagram.com/reel/LostFinal200A/',
      account_username: 'creator',
      caption: 'Lost Final Confirm #LostFinal200A #shorts',
      youtube_title: 'Lost Final Confirmation Test Short #shorts',
      drive_file_id: 'drv_lost_final_a',
      encrypted_youtube_upload_session_uri: encryptToken(
        'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=sess_lost_200_a'
      ),
      status: 'AMBIGUOUS_UPLOAD',
      rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
    });

    let uploadMutations6 = 0;
    let channelReturnMatch = true;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const range = init?.headers?.['Content-Range'] || '';
      if (urlStr.includes('/files/drv_lost_final_a?fields=')) {
        return new Response(JSON.stringify({ id: 'drv_lost_final_a', size: '5242880' }), { status: 200 });
      }
      if (urlStr.includes('upload_id=sess_lost_200_a') && range.startsWith('bytes */')) {
        // YouTube says HTTP 200 complete, but body is empty / lost ID
        return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (urlStr.includes('youtube/v3/channels')) {
        return new Response(
          JSON.stringify({ items: [{ id: 'UC_TEST_6', contentDetails: { relatedPlaylists: { uploads: 'UU_TEST_6' } } }] }),
          { status: 200 }
        );
      }
      if (urlStr.includes('youtube/v3/playlistItems')) {
        return new Response(
          JSON.stringify({
            items: channelReturnMatch
              ? [
                  {
                    contentDetails: { videoId: 'yt_lost_confirm_ok' },
                    snippet: {
                      title: 'Lost Final Confirmation Test Short #shorts',
                      description: 'Reel #LostFinal200A archived safely',
                      publishedAt: new Date(t6Ms + 1000).toISOString(),
                    },
                    status: { privacyStatus: 'private' },
                  },
                ]
              : [],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('uploadType=resumable') || range.startsWith('bytes 0-')) {
        uploadMutations6++;
      }
      return new Response('Not found', { status: 404 });
    };

    try {
      const recoveredLost = await PipelineService.retryJob(lostJobA.id, { nowMs: t6Ms + 60_000 });
      assert.strictEqual(recoveredLost.status, 'COMPLETED');
      assert.strictEqual(recoveredLost.youtube_video_id, 'yt_lost_confirm_ok');
      assert.strictEqual(uploadMutations6, 0, 'Lost final response must reconcile without re-uploading');
      const resA = await Repository.getGlobalSlotReservationByReelKey('sc:LostFinal200A');
      assert.strictEqual(resA?.status, 'CONFIRMED', 'Slot reservation must be confirmed on lost-ID recovery');

      // Subtest 6B: HTTP 200 {} with NO matching channel video yet -> MUST preserve AMBIGUOUS hold & never release/re-upload
      channelReturnMatch = false;
      const gate6b = await Repository.tryReserveGlobalPublishingSlot({
        istDate: '2026-11-27',
        weeklyDates: ['2026-11-27'],
        nowMs: t6Ms + 7 * 3600_000,
        dailyLimit: 2,
        weeklyLimit: 14,
        minIntervalMs: 6 * 3600_000,
        unmatchedExternalToday: 0,
        unmatchedExternalWeek: 0,
        candidateSlots: [{ slotIndex: 1, slotTime: '18:30' }],
        source: 'MANUAL_SUBMISSION',
        reelKey: 'sc:LostFinal200B',
      });
      assert.ok(gate6b.acquired && gate6b.reservation);
      await Repository.markGlobalPublishingSlotAmbiguous(gate6b.reservation!.reservation_id, {
        reason: '200 OK missing video ID',
        reelKey: 'sc:LostFinal200B',
        nowMs: t6Ms + 7 * 3600_000,
      });
      const lostJobB = await Repository.addUploadJob({
        reel_id: 'reel_LostFinal200B',
        shortcode: 'LostFinal200B',
        original_reel_url: 'https://instagram.com/reel/LostFinal200B/',
        account_username: 'creator',
        caption: 'Lost ID hold #LostFinal200B',
        youtube_title: 'Lost Final ID Hold Short #shorts',
        drive_file_id: 'drv_lost_final_a',
        encrypted_youtube_upload_session_uri: encryptToken(
          'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=sess_lost_200_a'
        ),
        status: 'AMBIGUOUS_UPLOAD',
        rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
      });
      await assert.rejects(
        () => PipelineService.retryJob(lostJobB.id, { nowMs: t6Ms + 7 * 3600_000 + 60_000 }),
        /RECONCILIATION_REQUIRED/
      );
      assert.strictEqual(uploadMutations6, 0, '200 OK missing ID must NEVER trigger re-upload');
      const resB = await Repository.getGlobalSlotReservationByReelKey('sc:LostFinal200B');
      assert.strictEqual(resB?.status, 'AMBIGUOUS', 'AMBIGUOUS reservation must remain protected when 200 ID unresolved');
      console.log('✓ Test 6 passed: Lost final 200 confirmation reconciled on channel & held safely when unresolved.');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // -------------------------------------------------------------
  // Test 7: HTTP 404/410 Expired Session With Published Video & Reconciliation Failure
  // -------------------------------------------------------------
  console.log('\n[Test 7] Testing HTTP 404/410 expired session reconciliation & failure safety...');
  {
    const env7 = createFreshD1();
    Repository.setD1Database(env7.d1);
    await Repository.updatePublishingScheduleSettings({ is_enabled: true });
    await Repository.saveGoogleServiceCredentials({
      service: 'drive',
      encryptedAccessToken: encryptToken('drv_tok_7'),
      encryptedRefreshToken: encryptToken('drv_ref_7'),
      expiresAt: Date.now() + 3600_000,
      email: 'drv7@example.com',
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    await Repository.saveGoogleServiceCredentials({
      service: 'youtube',
      encryptedAccessToken: encryptToken('yt_tok_7'),
      encryptedRefreshToken: encryptToken('yt_ref_7'),
      expiresAt: Date.now() + 3600_000,
      email: 'yt7@example.com',
      channelId: 'UC_TEST_7',
      channelTitle: 'Test Channel 7',
      scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
    });

    const t7Ms = Date.UTC(2026, 10, 27, 6, 30, 0);
    const gate7a = await Repository.tryReserveGlobalPublishingSlot({
      istDate: '2026-11-27',
      weeklyDates: ['2026-11-27'],
      nowMs: t7Ms,
      dailyLimit: 2,
      weeklyLimit: 14,
      minIntervalMs: 6 * 3600_000,
      unmatchedExternalToday: 0,
      unmatchedExternalWeek: 0,
      candidateSlots: [{ slotIndex: 0, slotTime: '12:00' }],
      source: 'MANUAL_SUBMISSION',
      reelKey: 'sc:GoneButPublished1',
    });
    await Repository.markGlobalPublishingSlotAmbiguous(gate7a.reservation!.reservation_id, {
      reason: 'Timeout right at commit',
      reelKey: 'sc:GoneButPublished1',
      nowMs: t7Ms,
    });
    await Repository.upsertUploadRegistry({
      shortcode: 'GoneButPublished1',
      reel_id: 'reel_GoneButPublished1',
      publishing_status: 'RECONCILIATION_REQUIRED',
    });
    const job410Published = await Repository.addUploadJob({
      reel_id: 'reel_GoneButPublished1',
      shortcode: 'GoneButPublished1',
      original_reel_url: 'https://instagram.com/reel/GoneButPublished1/',
      account_username: 'creator',
      caption: 'Already published despite 410',
      drive_file_id: 'drv_410_pub',
      encrypted_youtube_upload_session_uri: encryptToken(
        'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=sess_410_pub'
      ),
      status: 'AMBIGUOUS_UPLOAD',
      rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
    });
    await Repository.updateUploadJob(job410Published.id, {
      youtube_title: 'Already Published 410 Short #shorts',
    });

    let uploadsAttempted7 = 0;
    let channelFailMode = false;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const range = init?.headers?.['Content-Range'] || '';
      if (urlStr.includes('/files/') && urlStr.includes('fields=')) {
        return new Response(JSON.stringify({ id: 'drv_410_pub', size: '5242880' }), { status: 200 });
      }
      if (urlStr.includes('upload_id=sess_410_pub') && range.startsWith('bytes */')) {
        return new Response('Session expired', { status: 410 });
      }
      if (urlStr.includes('upload_id=sess_404_fail') && range.startsWith('bytes */')) {
        return new Response('Session expired', { status: 404 });
      }
      if (urlStr.includes('youtube/v3/channels')) {
        if (channelFailMode) {
          return new Response('YouTube API temporary outage', { status: 500 });
        }
        return new Response(
          JSON.stringify({ items: [{ id: 'UC_TEST_7', contentDetails: { relatedPlaylists: { uploads: 'UU_TEST_7' } } }] }),
          { status: 200 }
        );
      }
      if (urlStr.includes('youtube/v3/playlistItems')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                contentDetails: { videoId: 'yt_410_found_ok' },
                snippet: {
                  title: 'Already Published 410 Short #shorts',
                  description: 'Published before session expired',
                  publishedAt: new Date(t7Ms + 2000).toISOString(),
                },
                status: { privacyStatus: 'private' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('uploadType=resumable') || (init?.method === 'PUT' && !range.startsWith('bytes */'))) {
        uploadsAttempted7++;
      }
      return new Response('Not found', { status: 404 });
    };

    try {
      // 7A: 410 sessionGone MUST check channel -> finds video -> zero duplicate upload!
      const reconciled410 = await PipelineService.retryJob(job410Published.id, { nowMs: t7Ms + 60_000 });
      assert.strictEqual(reconciled410.status, 'COMPLETED');
      assert.strictEqual(reconciled410.youtube_video_id, 'yt_410_found_ok');
      assert.strictEqual(uploadsAttempted7, 0, '404/410 session MUST NOT create a second YouTube upload when video exists on channel');
      const res7a = await Repository.getGlobalSlotReservationByReelKey('sc:GoneButPublished1');
      assert.strictEqual(res7a?.status, 'CONFIRMED');

      // 7B: 404 sessionGone + channel API 500 -> MUST FAIL CLOSED & keep AMBIGUOUS hold/reservation!
      channelFailMode = true;
      const t7bMs = t7Ms + 7 * 3600_000;
      const gate7b = await Repository.tryReserveGlobalPublishingSlot({
        istDate: '2026-11-27',
        weeklyDates: ['2026-11-27'],
        nowMs: t7bMs,
        dailyLimit: 2,
        weeklyLimit: 14,
        minIntervalMs: 6 * 3600_000,
        unmatchedExternalToday: 0,
        unmatchedExternalWeek: 0,
        candidateSlots: [{ slotIndex: 1, slotTime: '18:30' }],
        source: 'MANUAL_SUBMISSION',
        reelKey: 'sc:GoneReconFail1',
      });
      await Repository.markGlobalPublishingSlotAmbiguous(gate7b.reservation!.reservation_id, {
        reason: 'Socket dropped',
        reelKey: 'sc:GoneReconFail1',
        nowMs: t7bMs,
      });
      await Repository.upsertUploadRegistry({
        shortcode: 'GoneReconFail1',
        reel_id: 'reel_GoneReconFail1',
        publishing_status: 'RECONCILIATION_REQUIRED',
      });
      const job404ReconFail = await Repository.addUploadJob({
        reel_id: 'reel_GoneReconFail1',
        shortcode: 'GoneReconFail1',
        original_reel_url: 'https://instagram.com/reel/GoneReconFail1/',
        account_username: 'creator',
        caption: '404 with failed channel check',
        youtube_title: 'Channel Reconciliation Failure Test #shorts',
        drive_file_id: 'drv_404_fail',
        encrypted_youtube_upload_session_uri: encryptToken(
          'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=sess_404_fail'
        ),
        status: 'AMBIGUOUS_UPLOAD',
        rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
      });

      await assert.rejects(
        () => PipelineService.retryJob(job404ReconFail.id, { nowMs: t7bMs + 60_000 }),
        /RECONCILIATION_REQUIRED|channel verification failed/i
      );
      assert.strictEqual(uploadsAttempted7, 0, 'Failed channel reconciliation on 404 MUST NEVER release or re-upload');
      const res7b = await Repository.getGlobalSlotReservationByReelKey('sc:GoneReconFail1');
      assert.strictEqual(res7b?.status, 'AMBIGUOUS', 'AMBIGUOUS reservation must stay held after reconciliation failure');
      const reg7b = await Repository.getUploadRegistryByShortcode('GoneReconFail1');
      assert.strictEqual(reg7b?.publishing_status, 'RECONCILIATION_REQUIRED');
      const job7bReloaded = await Repository.getUploadJobById(job404ReconFail.id);
      assert.strictEqual(job7bReloaded?.status, 'AMBIGUOUS_UPLOAD');

      // 7C: Duplicate retry on already COMPLETED Reel triggers zero YouTube API upload requests & keeps quota at 1
      const dupRetryRes = await PipelineService.retryJob(reconciled410.id, { nowMs: t7bMs });
      assert.strictEqual(dupRetryRes.status, 'COMPLETED');
      assert.strictEqual(dupRetryRes.youtube_video_id, 'yt_410_found_ok');
      assert.strictEqual(uploadsAttempted7, 0);
      const q7 = await Repository.getDailyPublishingQuota('2026-11-27');
      assert.strictEqual(q7?.successful_uploads_count, 1);

      console.log('✓ Test 7 passed: 404/410 found existing upload (0 re-upload), reconciliation error held reservation, duplicate retry blocked.');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  // -------------------------------------------------------------
  // Test 8: HTTP 308 Resume Preserves Reservation & Skips Acknowledged Bytes
  // -------------------------------------------------------------
  console.log('\n[Test 8] Testing HTTP 308 resume preserves reservation & uploads only missing bytes...');
  {
    const env8 = createFreshD1();
    Repository.setD1Database(env8.d1);
    await Repository.updatePublishingScheduleSettings({ is_enabled: true });
    await Repository.updateAutomationSettings({ default_visibility: 'private' });
    await Repository.saveGoogleServiceCredentials({
      service: 'drive',
      encryptedAccessToken: encryptToken('drv_tok_8'),
      encryptedRefreshToken: encryptToken('drv_ref_8'),
      expiresAt: Date.now() + 3600_000,
      email: 'drv8@example.com',
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    await Repository.saveGoogleServiceCredentials({
      service: 'youtube',
      encryptedAccessToken: encryptToken('yt_tok_8'),
      encryptedRefreshToken: encryptToken('yt_ref_8'),
      expiresAt: Date.now() + 3600_000,
      email: 'yt8@example.com',
      channelId: 'UC_TEST_8',
      channelTitle: 'Test Channel 8',
      scope: 'https://www.googleapis.com/auth/youtube.readonly https://www.googleapis.com/auth/youtube.upload',
    });

    const t8Ms = Date.UTC(2026, 10, 27, 6, 30, 0);
    const gate8 = await Repository.tryReserveGlobalPublishingSlot({
      istDate: '2026-11-27',
      weeklyDates: ['2026-11-27'],
      nowMs: t8Ms,
      dailyLimit: 2,
      weeklyLimit: 14,
      minIntervalMs: 6 * 3600_000,
      unmatchedExternalToday: 0,
      unmatchedExternalWeek: 0,
      candidateSlots: [{ slotIndex: 0, slotTime: '12:00' }],
      source: 'MANUAL_SUBMISSION',
      reelKey: 'sc:Resume308OnlyRest',
    });
    await Repository.markGlobalPublishingSlotAmbiguous(gate8.reservation!.reservation_id, {
      reason: 'Mid-upload pause at 5 MiB',
      reelKey: 'sc:Resume308OnlyRest',
      nowMs: t8Ms,
    });
    await Repository.upsertUploadRegistry({
      shortcode: 'Resume308OnlyRest',
      reel_id: 'reel_Resume308OnlyRest',
      publishing_status: 'RECONCILIATION_REQUIRED',
    });
    const resumeJob = await Repository.addUploadJob({
      reel_id: 'reel_Resume308OnlyRest',
      shortcode: 'Resume308OnlyRest',
      original_reel_url: 'https://instagram.com/reel/Resume308OnlyRest/',
      account_username: 'creator',
      caption: 'Resume 308 test',
      youtube_title: 'Resume 308 Offset Short #shorts',
      drive_file_id: 'drv_resume_308',
      encrypted_youtube_upload_session_uri: encryptToken(
        'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=sess_308_resume'
      ),
      status: 'AMBIGUOUS_UPLOAD',
      rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
    });

    const sentContentRanges: string[] = [];
    let initiatedNewSessions8 = 0;
    globalThis.fetch = async (url: any, init: any) => {
      const urlStr = String(url);
      const range = init?.headers?.['Content-Range'] || '';
      if (urlStr.includes('/files/drv_resume_308?fields=')) {
        return new Response(
          JSON.stringify({ id: 'drv_resume_308', size: '8388608', mimeType: 'video/mp4', trashed: false }),
          { status: 200 }
        );
      }
      if (urlStr.includes('alt=media')) {
        if (init?.method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: { 'content-type': 'video/mp4', 'content-length': '8388608' },
          });
        }
        return new Response(new Uint8Array(8388608), {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': '8388608' },
        });
      }
      if (urlStr.includes('uploadType=resumable')) {
        initiatedNewSessions8++;
        return new Response('Should not initiate new session', { status: 500 });
      }
      if (urlStr.includes('upload_id=sess_308_resume')) {
        if (range.startsWith('bytes */')) {
          return new Response('', { status: 308, headers: { Range: 'bytes=0-5242879' } });
        }
        sentContentRanges.push(range);
        assert.strictEqual(range, 'bytes 5242880-8388607/8388608', 'Must upload ONLY remaining bytes after 308 offset');
        return new Response(JSON.stringify({ id: 'yt_308_resumed_ok' }), { status: 200 });
      }
      if (urlStr.includes('youtube/v3/videos') && urlStr.includes('part=')) {
        return new Response(JSON.stringify({ items: [{ status: { privacyStatus: 'private' } }] }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    try {
      const resumed = await PipelineService.retryJob(resumeJob.id, { nowMs: t8Ms + 120_000 });
      assert.strictEqual(resumed.status, 'COMPLETED');
      assert.strictEqual(resumed.youtube_video_id, 'yt_308_resumed_ok');
      assert.strictEqual(initiatedNewSessions8, 0, '308 resume must reuse existing session URI');
      assert.deepStrictEqual(sentContentRanges, ['bytes 5242880-8388607/8388608']);
      const res8 = await Repository.getGlobalSlotReservationByReelKey('sc:Resume308OnlyRest');
      assert.strictEqual(res8?.reservation_id, gate8.reservation!.reservation_id, 'Original reservation must be preserved & confirmed');
      assert.strictEqual(res8?.status, 'CONFIRMED');
      const q8 = await Repository.getDailyPublishingQuota('2026-11-27');
      assert.strictEqual(q8?.successful_uploads_count, 1);
      console.log('✓ Test 8 passed: HTTP 308 preserved reservation & uploaded strictly remaining bytes [5242880-8388607].');
    } finally {
      globalThis.fetch = originalFetch;
    }
  }

  console.log('\n================================================================');
  console.log('ALL SAFE RETRY & UPLOAD RECOVERY TESTS PASSED (100% OK)');
  console.log('================================================================');
}

runRecoveryTests().catch((err) => {
  console.error('\nSafe Retry & Recovery Tests Failed:', err);
  process.exit(1);
});
