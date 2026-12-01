import assert from 'assert';
import { Repository } from '../src/server/db/repository';
import { PipelineService } from '../src/server/services/pipelineService';
import { DriveShortsSchedulerService } from '../src/server/queue/DriveShortsSchedulerService';
import { POST as submitReelHandler } from '../src/app/api/reels/submit/route';
import { encryptToken } from '../src/lib/crypto';
import { createSessionToken, SESSION_COOKIE_NAME, CSRF_HEADER_NAME, CSRF_COOKIE_NAME } from '../src/lib/auth';
import { NextRequest } from 'next/server';

export async function runPausedModeTests() {
  console.log('======================================================================');
  console.log('AUTOSHORTS READINESS GATE: SERVER-SIDE PAUSED-MODE ENFORCEMENT AUDIT');
  console.log('======================================================================\n');

  // Track any YouTube upload attempt
  let youtubeUploadCallCount = 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url.includes('googleapis.com/upload/youtube') || url.includes('youtube.googleapis.com')) {
      youtubeUploadCallCount++;
      throw new Error(`CRITICAL SECURITY VIOLATION: YouTube upload was called during paused mode test! URL: ${url}`);
    }
    // Return valid MP4 container buffer for stream probes
    if (url.endsWith('.mp4') || url.includes('mock-video-stream')) {
      const mp4Buffer = Buffer.alloc(1024);
      mp4Buffer.writeUInt32BE(32, 0); // box size
      mp4Buffer.write('ftyp', 4);     // box type
      mp4Buffer.write('mp42', 8);     // major brand
      return new Response(mp4Buffer, {
        status: 200,
        headers: {
          'Content-Type': 'video/mp4',
          'Content-Length': '1024',
          'Accept-Ranges': 'bytes',
        },
      });
    }
    // Return mock response for standard token/media checks
    if (url.includes('oauth2.googleapis.com/token')) {
      return new Response(JSON.stringify({ access_token: 'mock_token', expires_in: 3600 }), { status: 200 });
    }
    if (url.includes('drive/v3/files')) {
      return new Response(JSON.stringify({ id: 'mock_drive_file_id', size: '1000', trashed: false }), { status: 200 });
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };

  try {
    // Setup test standing rights
    await Repository.saveRightsDeclaration({
      operatorIdentity: 'operator-admin',
      policyVersion: '1.0.0',
      status: 'ACTIVE',
      declarationText: 'Standing distribution rights confirmed.',
      declaredAt: new Date().toISOString(),
    });

    // Seed mock Google credentials with proper AES-256-GCM ciphertexts
    const validEncryptedToken = encryptToken('mock_plain_token_12345');
    await Repository.saveGoogleServiceCredentials({
      service: 'drive',
      encryptedAccessToken: validEncryptedToken,
      encryptedRefreshToken: validEncryptedToken,
      expiresAt: Date.now() + 3600000,
      email: 'test@example.com',
      scope: 'https://www.googleapis.com/auth/drive.file',
    });
    await Repository.saveGoogleServiceCredentials({
      service: 'youtube',
      encryptedAccessToken: validEncryptedToken,
      encryptedRefreshToken: validEncryptedToken,
      expiresAt: Date.now() + 3600000,
      email: 'test@example.com',
      channelId: 'UCtestChannel1234567890',
      channelTitle: 'Test Channel',
      scope: 'https://www.googleapis.com/auth/youtube.upload',
    });

    // -------------------------------------------------------------------------
    // TEST 1: Normal manual submission while paused (is_enabled = 0)
    // -------------------------------------------------------------------------
    console.log('[Test 1] Normal manual submission while paused (is_enabled = 0)...');
    await Repository.updatePublishingScheduleSettings({ is_enabled: false });
    await Repository.updateAutomationSettings({ is_enabled: 0 });

    const reel1Shortcode = 'DCpauseNormal1';
    const res1 = await PipelineService.processSubmission({
      reelUrl: `https://www.instagram.com/reel/${reel1Shortcode}/`,
      directVideoUrl: 'https://cdn.example.com/mock-video-stream.mp4',
      confirmedRights: true,
    });

    assert.strictEqual(res1.status, 'MEDIA_AVAILABLE', 'Job must be stored in MEDIA_AVAILABLE state');
    assert.strictEqual(res1.youtube_video_id, null, 'YouTube video ID must be null');
    assert.ok(
      res1.error_details?.includes('Publishing schedule is currently paused'),
      `Error details must indicate schedule is paused: ${res1.error_details}`
    );
    assert.strictEqual(youtubeUploadCallCount, 0, 'Zero YouTube upload requests must be issued');
    console.log('  ✓ Test 1 Passed: Held safely in MEDIA_AVAILABLE, 0 uploads.\n');

    // -------------------------------------------------------------------------
    // TEST 2: Manual submission with sandbox: false
    // -------------------------------------------------------------------------
    console.log('[Test 2] Manual submission explicitly specifying sandbox: false...');
    const reel2Shortcode = 'DCpauseNoSand2';
    const res2 = await PipelineService.processSubmission(
      {
        reelUrl: `https://www.instagram.com/reel/${reel2Shortcode}/`,
        directVideoUrl: 'https://cdn.example.com/mock-video-stream2.mp4',
        confirmedRights: true,
      },
      { sandbox: false }
    );

    assert.strictEqual(res2.status, 'MEDIA_AVAILABLE', 'Job must remain in MEDIA_AVAILABLE');
    assert.strictEqual(res2.youtube_video_id, null, 'Zero YouTube video ID');
    assert.ok(
      res2.error_details?.includes('Publishing schedule is currently paused'),
      'Must cite paused publishing schedule'
    );
    assert.strictEqual(youtubeUploadCallCount, 0, 'Zero YouTube upload requests issued');
    console.log('  ✓ Test 2 Passed: sandbox: false cannot trigger live upload while paused.\n');

    // -------------------------------------------------------------------------
    // TEST 3: Manual submission with force/override parameters
    // -------------------------------------------------------------------------
    console.log('[Test 3] Manual submission with force/override parameter...');
    const reel3Shortcode = 'DCpauseForce3';
    const res3 = await PipelineService.processSubmission(
      {
        reelUrl: `https://www.instagram.com/reel/${reel3Shortcode}/`,
        directVideoUrl: 'https://cdn.example.com/mock-video-stream3.mp4',
        confirmedRights: true,
      },
      { sandbox: false, queueContext: { itemId: 'force_item_1', leaseToken: 'force_token' } } as any
    );

    assert.strictEqual(res3.status, 'MEDIA_AVAILABLE', 'Force parameters must not bypass paused schedule');
    assert.strictEqual(res3.youtube_video_id, null);
    assert.strictEqual(youtubeUploadCallCount, 0);
    console.log('  ✓ Test 3 Passed: Force/override parameters cannot bypass paused restriction.\n');

    // -------------------------------------------------------------------------
    // TEST 4: Direct API Request to /api/reels/submit
    // -------------------------------------------------------------------------
    console.log('[Test 4] Direct API POST request to /api/reels/submit...');
    process.env.ADMIN_ACCESS_KEY = 'test_admin_key_123';
    process.env.ADMIN_SESSION_SECRET = 'test_session_secret_12345678901234567890';
    const session = createSessionToken();
    const reel4Shortcode = 'DCpauseApiReq4';
    const mockReq = new NextRequest('https://autoshorts.local/api/reels/submit', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Cookie': `${SESSION_COOKIE_NAME}=${session.token}; ${CSRF_COOKIE_NAME}=${session.payload.csrf}`,
        [CSRF_HEADER_NAME]: session.payload.csrf,
        'Origin': 'https://autoshorts.local',
        'Sec-Fetch-Site': 'same-origin',
      },
      body: JSON.stringify({
        reelUrl: `https://www.instagram.com/reel/${reel4Shortcode}/`,
        directVideoUrl: 'https://cdn.example.com/mock-video-stream4.mp4',
        confirmedRights: true,
        sandbox: false,
      }),
    });

    const apiRes = await submitReelHandler(mockReq);
    const apiJson = await apiRes.json();
    console.log('Test 4 API Response:', apiRes.status, apiJson);

    assert.strictEqual(apiRes.status, 200, 'API returns HTTP 200');
    assert.strictEqual(apiJson.status, 'MEDIA_AVAILABLE', 'API response reports status MEDIA_AVAILABLE');
    assert.strictEqual(apiJson.paused, true, 'API response explicitly flags paused: true');
    assert.strictEqual(apiJson.youtube_video_id, null, 'API response has null youtube_video_id');
    assert.strictEqual(youtubeUploadCallCount, 0);
    console.log('  ✓ Test 4 Passed: Direct API request returns paused: true, 0 uploads.\n');

    // -------------------------------------------------------------------------
    // TEST 5: Scheduled dispatch while paused
    // -------------------------------------------------------------------------
    console.log('[Test 5] Scheduled dispatch while paused (Drive scheduler & runSync)...');
    const driveSchedResult = await DriveShortsSchedulerService.processSchedulerTick({
      forceSlot: true, // Attempt to force slot execution
      nowMs: Date.now(),
    });
    assert.strictEqual(driveSchedResult.status, 'IDLE', 'Drive scheduler must return IDLE while paused');
    assert.ok(
      driveSchedResult.message?.includes('PAUSED'),
      `Drive scheduler must report paused message: ${driveSchedResult.message}`
    );

    const syncResult = await PipelineService.runSync({ force: false });
    assert.strictEqual(syncResult.skipped, true, 'runSync must be skipped');
    assert.strictEqual(syncResult.reason, 'Automation is currently disabled in settings.');
    assert.strictEqual(youtubeUploadCallCount, 0);
    console.log('  ✓ Test 5 Passed: Scheduled dispatch strictly idle when paused.\n');

    // -------------------------------------------------------------------------
    // TEST 6: Retry while paused
    // -------------------------------------------------------------------------
    console.log('[Test 6] Retry operation while paused...');
    const retryJob = await Repository.addUploadJob({
      reel_id: 'reel_DCpauseRetry6',
      shortcode: 'DCpauseRetry6',
      account_username: 'creator',
      original_reel_url: 'https://www.instagram.com/reel/DCpauseRetry6/',
      caption: 'Retry test while paused',
      status: 'MEDIA_AVAILABLE',
      media_source_type: 'USER_DIRECT_STREAM',
      rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
    });

    let retryThrew = false;
    try {
      await PipelineService.retryJob(retryJob.id);
    } catch (err: any) {
      retryThrew = true;
      assert.ok(
        err.message.includes('Publishing schedule is currently paused'),
        `Retry error must indicate schedule paused: ${err.message}`
      );
    }
    assert.strictEqual(retryThrew, true, 'retryJob must throw when publishing schedule is paused');
    const reloadedRetryJob = await Repository.getUploadJobById(retryJob.id);
    assert.strictEqual(reloadedRetryJob?.status, 'MEDIA_AVAILABLE', 'Job remains held in MEDIA_AVAILABLE');
    assert.strictEqual(youtubeUploadCallCount, 0);
    console.log('  ✓ Test 6 Passed: retryJob safely deferred and held in MEDIA_AVAILABLE.\n');

    // -------------------------------------------------------------------------
    // TEST 7: Reconciliation while paused
    // -------------------------------------------------------------------------
    console.log('[Test 7] Reconciliation while paused...');
    const reconJob = await Repository.addUploadJob({
      reel_id: 'reel_DCpauseRecon7',
      shortcode: 'DCpauseRecon7',
      account_username: 'creator',
      original_reel_url: 'https://www.instagram.com/reel/DCpauseRecon7/',
      caption: 'Reconciliation test while paused',
      status: 'RECONCILIATION_REQUIRED',
      media_source_type: 'USER_DIRECT_STREAM',
      rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
    });

    // Calling retry on reconciliation job while paused must defer without upload
    let reconThrew = false;
    try {
      await PipelineService.retryJob(reconJob.id);
    } catch (err: any) {
      reconThrew = true;
      assert.ok(err.message.includes('Publishing schedule is currently paused'));
    }
    assert.strictEqual(reconThrew, true, 'Reconciliation retry must defer while paused');
    assert.strictEqual(youtubeUploadCallCount, 0, 'Zero uploads during reconciliation');
    console.log('  ✓ Test 7 Passed: Reconciliation deferred safely while paused.\n');

    console.log('======================================================================');
    console.log('ALL 7 SERVER-SIDE PAUSED-MODE SCENARIOS PASSED WITH ZERO UPLOADS!');
    console.log('======================================================================');
    return { success: true };
  } finally {
    globalThis.fetch = originalFetch;
    await Repository.updatePublishingScheduleSettings({ is_enabled: true });
    await Repository.updateAutomationSettings({ is_enabled: 1 });
  }
}

if (require.main === module) {
  runPausedModeTests()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Paused mode test failed:', err);
      process.exit(1);
    });
}
