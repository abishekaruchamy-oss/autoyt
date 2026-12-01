/**
 * tests/production-recovery-and-oauth-renewal.test.ts
 *
 * Covers Tasks 1-4:
 * 1. Apify Worker secret auto-provisioning into encrypted `apify_accounts`, `$5/mo` cap, masked API DTOs
 * 2. Independent OAuth Renewal Manager countdowns + 7D/5D/48H/24H/EXPIRED warning tiers
 * 3. Ordinary access-token refresh never resets 7-day Testing-mode grant timestamp
 * 4. Scheduled OAuth monitoring (`runScheduledOAuthRenewalCheck`) deduplication & failure alerts
 * 5. Guided `Reauthorize Both Google Accounts` authorize state tags & callback resilience (preserves healthy service)
 * 6. Pending-job diagnostic & non-publishing recovery (`diagnoseAndRecoverPendingJob` + `/api/uploads/[id]/recover`)
 */

import assert from 'node:assert';
import { NextRequest } from 'next/server';
import { Repository } from '../src/server/db/repository';
import {
  saveGoogleServiceCredentials,
  getGoogleOAuthHealthSummary,
  runGoogleOAuthDiagnostics,
  runScheduledOAuthRenewalCheck,
  TESTING_MODE_REFRESH_TTL_MS,
} from '../src/server/services/googleAuthService';
import { ApifyReelFallbackProvider } from '../src/server/media/apifyFallbackProvider';
import { PipelineService } from '../src/server/services/pipelineService';
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
  OAUTH_STATE_COOKIE_NAME,
  signOAuthStateCookieValue,
} from '../src/lib/auth';
import { GET as GET_APIFY_ACCOUNTS } from '../src/app/api/integrations/apify/accounts/route';
import { GET as GET_DRIVE_AUTH } from '../src/app/api/auth/google/drive/authorize/route';
import { GET as GET_YOUTUBE_AUTH } from '../src/app/api/auth/google/youtube/authorize/route';
import { GET as GET_GOOGLE_CALLBACK } from '../src/app/api/auth/google/callback/route';
import { POST as POST_RECOVER_JOB } from '../src/app/api/uploads/[id]/recover/route';

function makeAuthCookieReq(
  url: string,
  method: 'GET' | 'POST' = 'GET',
  body?: unknown,
  extraCookies?: string
): { req: NextRequest; sessionJti: string } {
  const { token, payload } = createSessionToken(3600);
  const csrf = 'csrf-test-token-123456';
  const cookieStr = [
    `${SESSION_COOKIE_NAME}=${token}`,
    `${CSRF_COOKIE_NAME}=${csrf}`,
    extraCookies || '',
  ]
    .filter(Boolean)
    .join('; ');
  const headers = new Headers({
    cookie: cookieStr,
    [CSRF_HEADER_NAME]: csrf,
  });
  if (body !== undefined) {
    headers.set('content-type', 'application/json');
  }
  return {
    req: new NextRequest(url, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    }),
    sessionJti: payload.jti,
  };
}

async function runTests() {
  console.log('================================================================');
  console.log('PRODUCTION RECOVERY, APIFY SECRET SYNC & OAUTH RENEWAL TESTS');
  console.log('================================================================\n');

  process.env.ADMIN_ACCESS_KEY = 'test-admin-key-99999999999999999999';
  process.env.ADMIN_SESSION_SECRET = 'test-session-secret-8888888888888888';
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
  process.env.GOOGLE_CLIENT_ID = 'test-client-id.apps.googleusercontent.com';
  process.env.GOOGLE_CLIENT_SECRET = 'test-client-secret-value';

  // 1. Apify Worker secret auto-provisioning + masked DTO + budget summary
  console.log('[Test 1] Apify APIFY_API_TOKEN auto-provisioning and masked API output...');
  Repository.resetDemo();
  process.env.APIFY_API_TOKEN = 'apify_api_secret_test_token_9876543210';

  const mockApifyUserFetch: typeof fetch = async (input) => {
    const u = typeof input === 'string' ? input : input.toString();
    if (u.includes('api.apify.com/v2/users/me')) {
      return new Response(
        JSON.stringify({
          data: { id: 'usr_prod_apify_1', username: 'prod_apify_user', plan: { id: 'FREE' } },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }
    return new Response('Not found', { status: 404 });
  };

  const provisioned = await ApifyReelFallbackProvider.ensureApifyAccountFromEnvSecret(mockApifyUserFetch);
  assert(provisioned !== null, 'Auto-provisioned encrypted account from Worker secret');
  assert.strictEqual(provisioned?.username, 'prod_apify_user');
  assert.strictEqual(provisioned?.monthly_budget_usd, 5.0);
  assert(!provisioned?.encrypted_api_token.includes('9876543210'), 'Plaintext API token must never be persisted');

  const apifyRes = await GET_APIFY_ACCOUNTS(
    makeAuthCookieReq('https://autoshorts.test/api/integrations/apify/accounts').req
  );
  const apifyJson = (await apifyRes.json()) as any;
  assert.strictEqual(apifyRes.status, 200);
  assert.strictEqual(apifyJson.envSecretConfigured, true);
  assert.strictEqual(apifyJson.accounts.length, 1);
  assert.strictEqual(apifyJson.budgetSummary.hardMonthlyCeilingUsd, 5);
  assert(!JSON.stringify(apifyJson).includes('9876543210'), 'API response must never leak raw APIFY_API_TOKEN');
  delete process.env.APIFY_API_TOKEN;
  console.log('  ✓ PASS: Worker secret auto-synced into encrypted Apify account without exposing token');

  // 2. OAuth Renewal Manager countdowns, multi-threshold stages & ordinary refresh preservation
  console.log('[Test 2] OAuth Renewal Manager independent countdowns & refresh preservation...');
  Repository.resetDemo();
  const baseNow = Date.parse('2026-11-29T15:00:00.000Z');
  const driveGrantMs = baseNow - 6 * 24 * 60 * 60 * 1000 - 6 * 60 * 60 * 1000; // 18h left -> 24H
  const ytGrantMs = baseNow - 2 * 24 * 60 * 60 * 1000 - 12 * 60 * 60 * 1000; // 4d 12h left -> 5D

  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: 'enc_acc_drive',
    encryptedRefreshToken: 'enc_ref_drive',
    expiresAt: baseNow - 1000,
    email: 'drive-prod@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
    createdAt: new Date(driveGrantMs).toISOString(),
    updatedAt: new Date(driveGrantMs).toISOString(),
  });
  await Repository.logActivity(
    'SETTINGS_UPDATED',
    'Google Drive account (drive-prod@example.com) authorized',
    undefined,
    { service: 'drive', email: 'drive-prod@example.com', hasRefreshToken: true }
  );
  // Adjust created_at timestamp cleanly for deterministic test logs
  const logs = await Repository.getActivityLogs(10);
  if (logs[0]) logs[0].created_at = new Date(driveGrantMs).toISOString();

  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: 'enc_acc_yt',
    encryptedRefreshToken: 'enc_ref_yt',
    expiresAt: baseNow + 3600_000,
    email: 'yt-prod@example.com',
    channelId: 'UCggMo0wtdbONWOM-aKns4uA',
    channelTitle: 'Tfilm',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
    createdAt: new Date(ytGrantMs).toISOString(),
    updatedAt: new Date(ytGrantMs).toISOString(),
  });
  await Repository.logActivity(
    'SETTINGS_UPDATED',
    'Google YouTube account (yt-prod@example.com) authorized',
    undefined,
    { service: 'youtube', email: 'yt-prod@example.com', hasRefreshToken: true }
  );
  const logs2 = await Repository.getActivityLogs(10);
  if (logs2[0]) logs2[0].created_at = new Date(ytGrantMs).toISOString();

  const preHealth = await getGoogleOAuthHealthSummary({ nowMs: baseNow });
  assert.strictEqual(preHealth.consentScreenMode, 'testing', 'Consent mode must remain in Testing');
  assert.strictEqual(preHealth.drive.warningStage, '24H');
  assert.strictEqual(preHealth.youtube.warningStage, '5D');
  assert.strictEqual(preHealth.overallUrgency, '24H');
  assert(preHealth.drive.countdownText.includes('18h'), `Expected 18h countdown, got ${preHealth.drive.countdownText}`);
  assert(preHealth.drive.warningMessage?.includes('IST'), `Expected IST expiry in 24H warning, got ${preHealth.drive.warningMessage}`);
  assert(preHealth.youtube.warningMessage?.includes('IST'), `Expected IST expiry in 5D warning, got ${preHealth.youtube.warningMessage}`);

  // Also check explicit 48H warning threshold in Testing mode
  const fortyEightHHealth = await getGoogleOAuthHealthSummary({
    nowMs: ytGrantMs + TESTING_MODE_REFRESH_TTL_MS - 36 * 60 * 60 * 1000,
  });
  assert.strictEqual(fortyEightHHealth.youtube.warningStage, '48H');
  assert(fortyEightHHealth.youtube.warningMessage?.includes('IST'), '48H warning includes exact IST expiry');

  // Run diagnostics with ordinary refresh -> MUST NOT reset grant timestamps
  const diagRes = await runGoogleOAuthDiagnostics({
    service: 'all',
    forceRefresh: true,
    nowMs: baseNow + 10_000,
    refreshFn: async () => ({ accessToken: 'ya29.refreshed', expiresIn: 3600 }),
    driveQuotaFn: async () => ({ available: true, usedBytes: 1000, totalBytes: 5000 }),
    youtubeChannelFn: async () => ({ id: 'UCggMo0wtdbONWOM-aKns4uA', title: 'Tfilm' }),
  });
  assert.strictEqual(diagRes.ok, true);
  assert.strictEqual(
    diagRes.summary.drive.lastAuthorizedAt,
    new Date(driveGrantMs).toISOString(),
    'Ordinary access-token refresh must NOT reset Drive 7-day consent clock'
  );
  assert.strictEqual(
    diagRes.summary.drive.testingModeRenewalDeadline,
    new Date(driveGrantMs + TESTING_MODE_REFRESH_TTL_MS).toISOString()
  );
  console.log('  ✓ PASS: Independent 24H/5D thresholds computed accurately & ordinary refreshes preserve 7-day clock');

  // 3. Scheduled Cron OAuth Renewal Monitor deduplication + failure alert without disconnecting
  console.log('[Test 3] Scheduled OAuth monitor warnings & failure alert without auto-disconnect...');
  const sched1 = await runScheduledOAuthRenewalCheck({
    nowMs: baseNow + 20_000,
    diagnosticsFn: async () => diagRes,
  });
  assert.strictEqual(sched1.skipped, false);
  assert.strictEqual(sched1.ok, true);
  assert.strictEqual(sched1.warningsEmitted.length, 2, 'Should emit deduplicated warning once per service stage');

  const sched2 = await runScheduledOAuthRenewalCheck({
    nowMs: baseNow + 30_000,
    minIntervalMs: 0,
    diagnosticsFn: async () => diagRes,
  });
  assert.strictEqual(sched2.warningsEmitted.length, 0, 'Repeated scheduled checks must NOT duplicate warnings for same threshold');

  const schedFail = await runScheduledOAuthRenewalCheck({
    nowMs: baseNow + 40_000,
    minIntervalMs: 0,
    diagnosticsFn: async () => {
      throw new Error('Simulated upstream OAuth timeout');
    },
  });
  assert.strictEqual(schedFail.ok, false);
  const afterFailSummary = await getGoogleOAuthHealthSummary({ nowMs: baseNow + 50_000 });
  assert.strictEqual(afterFailSummary.lastMonitorCheck?.ok, false);
  assert.strictEqual(afterFailSummary.drive.connected, true, 'Monitoring failure must preserve Drive connection');
  assert.strictEqual(afterFailSummary.youtube.connected, true, 'Monitoring failure must preserve YouTube connection');
  console.log('  ✓ PASS: Scheduled OAuth monitor deduplicates alerts & flags errors while preserving connections');

  // 4. Guided Reauthorize Both Google Accounts flow (`flow=both` + partial failure preservation)
  console.log('[Test 4] Guided Dual-Account Reauthorization flow & partial failure isolation...');
  const { req: driveAuthReq } = makeAuthCookieReq(
    'https://autoshorts.test/api/auth/google/drive/authorize?flow=both'
  );
  const driveAuthRes = await GET_DRIVE_AUTH(driveAuthReq);
  assert.strictEqual(driveAuthRes.status, 307);
  const driveLocation = new URL(driveAuthRes.headers.get('location') || '');
  const driveState = driveLocation.searchParams.get('state') || '';
  assert(driveState.length > 0);
  const stateConsumedCheck = await Repository.consumeOAuthStateRecord(driveState);
  assert.strictEqual(stateConsumedCheck?.provider, 'google_drive:reauth_both');

  // Re-save state to test partial callback error preserving healthy Drive & flagging only YouTube
  await Repository.saveOAuthState(
    'yt_fail_state_123',
    'https://autoshorts.test/api/auth/google/callback',
    600_000,
    'google_youtube:reauth_both'
  );
  const { req: ytAuthReq } = makeAuthCookieReq(
    'https://autoshorts.test/api/auth/google/youtube/authorize?flow=both'
  );
  const ytAuthRes = await GET_YOUTUBE_AUTH(ytAuthReq);
  assert.strictEqual(ytAuthRes.status, 307);

  // Access denied on YouTube callback -> preserves existing healthy Drive & YouTube credentials, requests ONLY YouTube
  const { token: ytSessionTok } = createSessionToken(3600);
  const { payload: ytSessionPayload } = await import('../src/lib/auth').then((m) => ({
    payload: m.verifySessionToken(ytSessionTok)!,
  }));
  const signedOauthCookie = signOAuthStateCookieValue('yt_fail_state_123', ytSessionPayload.jti);
  const denyCallbackReq = new NextRequest(
    'https://autoshorts.test/api/auth/google/callback?error=access_denied&state=yt_fail_state_123',
    {
      headers: new Headers({
        cookie: `${SESSION_COOKIE_NAME}=${ytSessionTok}; ${OAUTH_STATE_COOKIE_NAME}=${signedOauthCookie}`,
      }),
    }
  );
  const denyRes = await GET_GOOGLE_CALLBACK(denyCallbackReq);
  assert.strictEqual(denyRes.status, 307);
  const denyLoc = denyRes.headers.get('location') || '';
  assert(denyLoc.includes('error=access_denied'));
  assert(denyLoc.includes('reauth_both=youtube_failed'), `Expected reauth_both=youtube_failed in ${denyLoc}`);
  assert((await Repository.getGoogleServiceCredentials('drive')) !== null, 'Healthy Drive must remain untouched on YouTube failure');
  console.log('  ✓ PASS: Guided dual reauth tags states and preserves healthy connection on failure');

  // 5. Pending Job (`DgAnFm8PZkv`) Non-Publishing Recovery & Unauthenticated Guard
  console.log('[Test 5] Pending job diagnostic & recovery without unintended publish...');
  Repository.resetDemo();
  const unauthRecover = await POST_RECOVER_JOB(
    new NextRequest('https://autoshorts.test/api/uploads/job_pending/recover', { method: 'POST' }),
    { params: Promise.resolve({ id: 'job_pending' }) }
  );
  assert.strictEqual(unauthRecover.status, 401, 'Recover route must require admin session');

  const pendingJob = await Repository.addUploadJob({
    id: 'job_pending_dgan',
    reel_id: 'reel_DgAnFm8PZkv',
    instagram_account_id: 'acc_zack',
    account_username: 'zackdfilms',
    caption: 'Orangutan Nearly Drowns Getting Food',
    original_reel_url: 'https://www.instagram.com/reel/DgAnFm8PZkv/',
    shortcode: 'DgAnFm8PZkv',
    media_source_type: 'PUBLIC_IG_NATIVE',
    rights_confirmed: true, rights_status: 'RIGHTS_CONFIRMED', rights_evidence: 'Test fixture explicit rights confirmation',
    status: 'MEDIA_AVAILABLE',
    error_details: 'Media source ready. YouTube channel not connected - connect in Settings to execute Drive archive and YouTube upload.',
    retry_count: 0,
    max_retries: 3,
    detected_at: '2026-11-21T17:49:23.571Z',
  });

  // 5a: When public probe fails and no Apify is configured -> marks explicit recoverable FAILED without publishing
  const { ReClipYtDlpProvider } = await import('../src/server/media/reclipProvider');
  const origReclipCanResolve = ReClipYtDlpProvider.prototype.canResolve;
  ReClipYtDlpProvider.prototype.canResolve = () => false;
  let diagReport: Awaited<ReturnType<typeof PipelineService.diagnoseAndRecoverPendingJob>>;
  try {
    diagReport = await PipelineService.diagnoseAndRecoverPendingJob(pendingJob.id, {
      disableApifyFallback: true,
      fetchFn: async () =>
        new Response('<html><body>Instagram Login</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    });
  } finally {
    ReClipYtDlpProvider.prototype.canResolve = origReclipCanResolve;
  }
  assert.strictEqual(diagReport.outcome, 'RECOVERABLE_FAILURE');
  assert.strictEqual(diagReport.updatedStatus, 'FAILED');
  assert.strictEqual(diagReport.youtubeVideoExists, false);
  assert.strictEqual(diagReport.driveArchiveExists, false);
  assert(
    diagReport.message.includes('[RECOVERABLE]'),
    `Expected explicit [RECOVERABLE] diagnostic, got: ${diagReport.message}`
  );

  // 5b: Registry already published -> reconciles without creating duplicate uploads
  await Repository.upsertUploadRegistry({
    shortcode: 'DgAnFm8PZkv',
    reel_id: 'reel_DgAnFm8PZkv',
    youtube_video_id: 'alreadyYt123',
    youtube_video_url: 'https://youtube.com/shorts/alreadyYt123',
    publishing_status: 'PUBLISHED',
  });
  const dupReport = await PipelineService.diagnoseAndRecoverPendingJob(pendingJob.id);
  assert.strictEqual(dupReport.outcome, 'ALREADY_PUBLISHED');
  assert.strictEqual(dupReport.updatedStatus, 'COMPLETED');
  assert.strictEqual(dupReport.job.youtube_video_id, 'alreadyYt123');
  console.log('  ✓ PASS: Pending-job diagnostic accurately classifies recoverable failure & prevents duplicate uploads');

  console.log('\n================================================================');
  console.log('PRODUCTION RECOVERY & OAUTH RENEWAL SUITE: ALL 5 TESTS PASSED');
  console.log('================================================================');
}

runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
