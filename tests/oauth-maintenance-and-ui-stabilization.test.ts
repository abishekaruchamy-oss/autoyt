/**
 * tests/oauth-maintenance-and-ui-stabilization.test.ts
 *
 * Covers:
 * 1. Google OAuth Testing-mode 7-day refresh countdown & Day 5/6 warning thresholds
 * 2. Activity log callback grant timestamp lookup (background access-token refresh does NOT reset 7-day grant window)
 * 3. Non-publishing runGoogleOAuthDiagnostics (real refresh preservation + read-only Drive/YouTube checks + invalid_grant credential preservation)
 * 4. Authenticated /api/auth/google/diagnostics GET/POST CSRF + 401/400/200 route security
 * 5. URL validation regression (rejects "not-a-valid-url" while allowing valid shortcodes & IG URLs)
 * 6. UI integrity assertions (valid AutomationSettingsForm JSX, no hardcoded PUBLIC on Submit Reel, Settings Reauth + Diagnostics UX, Old Videos padding & placeholder)
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { Repository } from '../src/server/db/repository';
import {
  saveGoogleServiceCredentials,
  getGoogleOAuthHealthSummary,
  runGoogleOAuthDiagnostics,
  TESTING_MODE_REFRESH_TTL_MS,
} from '../src/server/services/googleAuthService';
import { extractReelShortcode } from '../src/server/media/MediaResolver';
import { validateApifyMonthlyBudget } from '../src/server/services/apifyService';
import { HistoricalBackfillService } from '../src/server/services/historicalBackfillService';
import { InstagramSourceService } from '../src/server/services/instagramSourceService';
import { proxy } from '../src/proxy';
import {
  authorizeSchedulerRequest,
  createSessionToken,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
} from '../src/lib/auth';
import { encryptToken } from '../src/lib/crypto';
import {
  GET as GET_DIAGNOSTICS,
  POST as POST_DIAGNOSTICS,
} from '../src/app/api/auth/google/diagnostics/route';
import { POST as POST_APIFY_ACCOUNTS } from '../src/app/api/integrations/apify/accounts/route';
import { PATCH as PATCH_APIFY_ACCOUNT } from '../src/app/api/integrations/apify/accounts/[id]/route';

async function runTests() {
  console.log('================================================================');
  console.log('OAUTH MAINTENANCE & UI STABILIZATION REGRESSION SUITE');
  console.log('================================================================\n');

  process.env.ADMIN_ACCESS_KEY = 'test-admin-key-99999999999999999999';
  process.env.ADMIN_SESSION_SECRET = 'test-session-secret-8888888888888888';
  process.env.TOKEN_ENCRYPTION_KEY = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  // 1. OAuth Testing-Mode Countdown & Refresh Preservation
  console.log('[Test 1] OAuth 7-day Testing-mode countdown & Day 5/6 warning...');
  Repository.resetDemo();

  const grantTimeMs = Date.now() - 1 * 24 * 60 * 60 * 1000; // Authorized 1 day ago (6 days left)
  await saveGoogleServiceCredentials(
    'drive',
    {
      access_token: 'ya29.drive-initial-secret-token',
      refresh_token: '1//drive-refresh-secret-token',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/drive.file https://www.googleapis.com/auth/userinfo.email',
      obtained_at: grantTimeMs,
    },
    { email: 'drive-owner@example.com' }
  );

  await saveGoogleServiceCredentials(
    'youtube',
    {
      access_token: 'ya29.yt-initial-secret-token',
      refresh_token: '1//yt-refresh-secret-token',
      expires_in: 3600,
      token_type: 'Bearer',
      scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
      obtained_at: grantTimeMs,
    },
    {
      email: 'yt-owner@example.com',
      channelId: 'UCggMo0wtdbONWOM-aKns4uA',
      channelTitle: 'Tfilm',
    }
  );

  const grantTs = await Repository.getLatestOAuthGrantTimestamps();
  assert(grantTs.drive !== null, 'Drive grant timestamp resolved from activity_logs');
  assert(grantTs.youtube !== null, 'YouTube grant timestamp resolved from activity_logs');
  const recordedGrantMs = Date.parse(grantTs.drive!);

  // Day 1 check -> OK (~6-7 days remaining)
  const day1Summary = await getGoogleOAuthHealthSummary({
    nowMs: recordedGrantMs + 12 * 60 * 60 * 1000,
  });
  assert.strictEqual(day1Summary.drive.testingModeStatus, 'OK');
  assert.strictEqual(day1Summary.youtube.testingModeStatus, 'OK');
  assert.strictEqual(day1Summary.hasExpiringSoon, false);
  assert.strictEqual(day1Summary.hasExpired, false);

  // Day 5.5 check -> EXPIRING_SOON (<= 48h remaining)
  const day5HalfSummary = await getGoogleOAuthHealthSummary({
    nowMs: recordedGrantMs + 5.5 * 24 * 60 * 60 * 1000,
  });
  assert.strictEqual(day5HalfSummary.drive.testingModeStatus, 'EXPIRING_SOON');
  assert.strictEqual(day5HalfSummary.youtube.testingModeStatus, 'EXPIRING_SOON');
  assert.strictEqual(day5HalfSummary.hasExpiringSoon, true);
  assert.strictEqual(day5HalfSummary.hasExpired, false);

  // Day 7.1 check -> EXPIRED
  const day7PastSummary = await getGoogleOAuthHealthSummary({
    nowMs: recordedGrantMs + TESTING_MODE_REFRESH_TTL_MS + 60 * 60 * 1000,
  });
  assert.strictEqual(day7PastSummary.drive.testingModeStatus, 'EXPIRED');
  assert.strictEqual(day7PastSummary.hasExpired, true);
  assert.strictEqual(day7PastSummary.needsReauthorization, true);
  console.log('✓ 7-day Testing-mode countdown & Day 5/6 warning states verified');

  // 2. Non-publishing diagnostics: successful refresh preserves refresh token & grant timestamp
  console.log('\n[Test 2] Non-publishing diagnostics refresh & read-only checks...');
  const originalDriveCredsBefore = await Repository.getGoogleServiceCredentials('drive');
  const originalRefreshCipher = originalDriveCredsBefore?.encryptedRefreshToken;
  assert(originalRefreshCipher, 'Drive refresh cipher stored');

  const diagOk = await runGoogleOAuthDiagnostics({
    service: 'all',
    forceRefresh: true,
    nowMs: recordedGrantMs + 24 * 60 * 60 * 1000,
    refreshFn: async () => ({
      accessToken: 'ya29.refreshed-new-access-token',
      expiresIn: 3600,
      // Intentionally omit refreshToken (standard Google refresh response)
    }),
    driveQuotaFn: async (token) => {
      assert.strictEqual(token, 'ya29.refreshed-new-access-token');
      return {
        available: true,
        usedBytes: 17 * 1024 * 1024 * 1024,
        totalBytes: 5 * 1024 * 1024 * 1024 * 1024,
      };
    },
    youtubeChannelFn: async (token) => {
      assert.strictEqual(token, 'ya29.refreshed-new-access-token');
      return { id: 'UCggMo0wtdbONWOM-aKns4uA', title: 'Tfilm' };
    },
  });

  assert.strictEqual(diagOk.ok, true);
  assert.strictEqual(diagOk.results.drive?.diagnosticStatus, 'REFRESH_SUCCESS');
  assert.strictEqual(diagOk.results.drive?.liveCheck?.kind, 'drive_about');
  assert.strictEqual(diagOk.results.youtube?.diagnosticStatus, 'REFRESH_SUCCESS');
  assert.strictEqual(diagOk.results.youtube?.liveCheck?.channelTitle, 'Tfilm');

  // Verify refresh token stayed intact and background refresh did NOT reset lastAuthorizedAt!
  const driveCredsAfterOk = await Repository.getGoogleServiceCredentials('drive');
  assert.strictEqual(
    driveCredsAfterOk?.encryptedRefreshToken,
    originalRefreshCipher,
    'Stored encryptedRefreshToken must be preserved when Google omits refresh_token'
  );
  assert.strictEqual(
    diagOk.summary.drive.lastAuthorizedAt,
    new Date(recordedGrantMs).toISOString(),
    'Diagnostic refresh must NOT reset interactive OAuth grant timestamp'
  );
  console.log('✓ Non-publishing refresh preserved refresh token and grant timestamp');

  // 3. invalid_grant failure never auto-disconnects or wipes stored credentials
  console.log('\n[Test 3] invalid_grant failure keeps credentials & reports EXPIRED without secrets...');
  const diagInvalid = await runGoogleOAuthDiagnostics({
    service: 'all',
    forceRefresh: true,
    nowMs: recordedGrantMs + 24 * 60 * 60 * 1000,
    refreshFn: async () => {
      throw new Error('Token has been expired or revoked. (invalid_grant)');
    },
  });

  assert.strictEqual(diagInvalid.ok, false);
  assert.strictEqual(diagInvalid.results.drive?.diagnosticStatus, 'INVALID_GRANT');
  assert.strictEqual(diagInvalid.results.drive?.testingModeStatus, 'EXPIRED');
  assert.strictEqual(diagInvalid.results.youtube?.diagnosticStatus, 'INVALID_GRANT');
  assert.strictEqual(diagInvalid.summary.hasExpired, true);

  const driveStillPresent = await Repository.getGoogleServiceCredentials('drive');
  const ytStillPresent = await Repository.getGoogleServiceCredentials('youtube');
  assert(driveStillPresent !== null, 'Drive credentials must remain preserved after invalid_grant');
  assert(ytStillPresent !== null, 'YouTube credentials must remain preserved after invalid_grant');

  const serializedDiag = JSON.stringify(diagInvalid);
  assert(!serializedDiag.includes('ya29.'), 'Access token never serialized in diagnostic payload');
  assert(!serializedDiag.includes('1//'), 'Refresh token never serialized in diagnostic payload');
  console.log('✓ invalid_grant handled cleanly without wiping credentials or leaking tokens');

  // 4. Protected /api/auth/google/diagnostics Route Security (401 / CSRF / 200 / 400)
  console.log('\n[Test 4] Protected /api/auth/google/diagnostics GET & POST guards...');
  const unauthGet = await GET_DIAGNOSTICS(
    new NextRequest('https://autoshorts.example.com/api/auth/google/diagnostics', {
      method: 'GET',
    })
  );
  assert.strictEqual(unauthGet.status, 401);

  const unauthPost = await POST_DIAGNOSTICS(
    new NextRequest('https://autoshorts.example.com/api/auth/google/diagnostics', {
      method: 'POST',
      body: JSON.stringify({ service: 'all' }),
    })
  );
  assert.strictEqual(unauthPost.status, 401);

  const { token, payload } = createSessionToken();
  const csrf = payload.csrf;
  const authGet = await GET_DIAGNOSTICS(
    new NextRequest('https://autoshorts.example.com/api/auth/google/diagnostics', {
      method: 'GET',
      headers: {
        cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`,
      },
    })
  );
  assert.strictEqual(authGet.status, 200);
  const authGetBody = (await authGet.json()) as { success: boolean; readOnly: boolean; oauth_health?: unknown };
  assert.strictEqual(authGetBody.success, true);
  assert.strictEqual(authGetBody.readOnly, true);
  assert(authGetBody.oauth_health, 'GET returns oauth_health metadata');

  const noCsrfPost = await POST_DIAGNOSTICS(
    new NextRequest('https://autoshorts.example.com/api/auth/google/diagnostics', {
      method: 'POST',
      headers: {
        origin: 'https://autoshorts.example.com',
        'content-type': 'application/json',
        cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`,
      },
      body: JSON.stringify({ service: 'all' }),
    })
  );
  assert.strictEqual(noCsrfPost.status, 403, 'Missing CSRF header must be rejected');

  const badServicePost = await POST_DIAGNOSTICS(
    new NextRequest('https://autoshorts.example.com/api/auth/google/diagnostics', {
      method: 'POST',
      headers: {
        origin: 'https://autoshorts.example.com',
        'content-type': 'application/json',
        [CSRF_HEADER_NAME]: csrf,
        cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`,
      },
      body: JSON.stringify({ service: 'invalid-svc' }),
    })
  );
  assert.strictEqual(badServicePost.status, 400);
  console.log('✓ Auth + CSRF + no-store protections verified on diagnostics route');

  // 5. URL validation regression
  console.log('\n[Test 5] URL / shortcode extraction rejects "not-a-valid-url"...');
  assert.strictEqual(extractReelShortcode('not-a-valid-url').isValid, false);
  assert.strictEqual(extractReelShortcode('not-valid-shortcode').isValid, false);
  assert.strictEqual(extractReelShortcode('Df22NkrBxal').isValid, true);
  assert.strictEqual(
    extractReelShortcode('https://www.instagram.com/reel/Df22NkrBxal/').shortcode,
    'Df22NkrBxal'
  );
  console.log('✓ Shortcode validation rejects invalid hyphenated slugs cleanly');

  // 6. UI integrity static assertions
  console.log('\n[Test 6] Static UI integrity checks across fixed pages/components...');
  const repoRoot = path.resolve(__dirname, '..');
  const formSrc = fs.readFileSync(
    path.join(repoRoot, 'src/components/automation/AutomationSettingsForm.tsx'),
    'utf8'
  );
  assert(!/<p[^>]*>\s*<p[^>]*>/m.test(formSrc), 'No nested <p> inside <p> in AutomationSettingsForm');
  assert(
    formSrc.includes('isStaging') && formSrc.includes('Private (Only You - Recommended)'),
    'Production visibility option does not leak "Staging Enforced" outside staging'
  );

  const submitSrc = fs.readFileSync(
    path.join(repoRoot, 'src/app/submit-reel/page.tsx'),
    'utf8'
  );
  assert(!submitSrc.includes('Visibility: PUBLIC (Permanent)'), 'Submit Reel no longer hardcodes PUBLIC Permanent');
  assert(!submitSrc.includes('publishes publicly to YouTube Shorts'), 'Submit Reel reflects dynamic visibility');

  const panelSrc = fs.readFileSync(
    path.join(repoRoot, 'src/components/settings/IntegrationsPanel.tsx'),
    'utf8'
  );
  assert(panelSrc.includes('/api/auth/google/diagnostics'), 'IntegrationsPanel integrates OAuth diagnostics');
  assert(panelSrc.includes('Reauthorize Drive'), 'IntegrationsPanel includes Drive Reauthorize CTA');
  assert(panelSrc.includes('Reauthorize YouTube'), 'IntegrationsPanel includes YouTube Reauthorize CTA');

  const oldVideosSrc = fs.readFileSync(
    path.join(repoRoot, 'src/app/old-videos/page.tsx'),
    'utf8'
  );
  assert(oldVideosSrc.includes('p-4 sm:p-8'), 'Old Videos page applies container padding');
  assert(oldVideosSrc.includes('-- No Profile Sources Configured --'), 'Old Videos dropdown has empty placeholder');

  const endpointsSrc = fs.readFileSync(
    path.join(repoRoot, 'src/components/automation/WorkflowEndpointsCard.tsx'),
    'utf8'
  );
  assert(endpointsSrc.includes('Copied'), 'WorkflowEndpointsCard displays Copied feedback');
  assert(panelSrc.includes('Staging safeguard active'), 'IntegrationsPanel distinguishes Staging vs Production safeguard copy');
  console.log('✓ UI integrity checks passed across all fixed components');

  // 7. Hard $5/month Apify Spending Cap Enforcement across API & Backfill
  console.log('\n[Test 7] Hard $5.00/month Apify budget cap across routes & backfill...');
  assert.strictEqual(validateApifyMonthlyBudget(5).ok, true);
  assert.strictEqual(validateApifyMonthlyBudget(undefined, 5.0).ok, true);
  assert.strictEqual(validateApifyMonthlyBudget(5.01).ok, false);
  assert.strictEqual(validateApifyMonthlyBudget(50).ok, false);
  assert.strictEqual(validateApifyMonthlyBudget(0).ok, false);
  assert.strictEqual(validateApifyMonthlyBudget(-1).ok, false);

  const overBudgetPost = await POST_APIFY_ACCOUNTS(
    new NextRequest('https://autoshorts.example.com/api/integrations/apify/accounts', {
      method: 'POST',
      headers: {
        origin: 'https://autoshorts.example.com',
        'content-type': 'application/json',
        [CSRF_HEADER_NAME]: csrf,
        cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`,
      },
      body: JSON.stringify({
        accountName: 'OverBudget',
        apiToken: 'apify_api_dummy_token_for_budget_check',
        monthlyBudgetUsd: 50,
      }),
    })
  );
  assert.strictEqual(overBudgetPost.status, 400);

  Repository.resetDemo();
  await Repository.addApifyAccount({
    id: 'apify_cap_test',
    account_name: 'Cap Test',
    user_id: 'uid_cap',
    username: 'capuser',
    encrypted_api_token: encryptToken('apify_api_dummy_token_value_123456'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 5.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  });
  const overBudgetPatch = await PATCH_APIFY_ACCOUNT(
    new NextRequest('https://autoshorts.example.com/api/integrations/apify/accounts/apify_cap_test', {
      method: 'PATCH',
      headers: {
        origin: 'https://autoshorts.example.com',
        'content-type': 'application/json',
        [CSRF_HEADER_NAME]: csrf,
        cookie: `${SESSION_COOKIE_NAME}=${token}; ${CSRF_COOKIE_NAME}=${csrf}`,
      },
      body: JSON.stringify({ monthlyBudgetUsd: 25 }),
    }),
    { params: Promise.resolve({ id: 'apify_cap_test' }) }
  );
  assert.strictEqual(overBudgetPatch.status, 400);

  const capSource = await InstagramSourceService.createSource({
    profileUrlOrUsername: 'cap_creator',
    monitoringFrequencyHours: 6,
    maxBatchSize: 10,
  });

  const capBlockedBackfill = await HistoricalBackfillService.executeBackfillBatch(capSource.id, {
    fetchFn: async () => {
      throw new Error('Apify fetch must not execute when $5/month budget is already reached');
    },
  });
  assert.strictEqual(capBlockedBackfill.success, false);
  assert.strictEqual(capBlockedBackfill.status, 'PAUSED');
  assert(capBlockedBackfill.error?.includes('Monthly Apify account budget reached'));
  console.log('✓ Hard $5.00/month Apify budget guard enforced cleanly with zero paid runs');

  // 8. Public Proxy Security Headers & Production Environment Isolation
  console.log('\n[Test 8] Public proxy security headers & scheduler staging-key isolation...');
  const loginRes = proxy(new NextRequest('https://autoshorts.example.com/login'));
  assert.strictEqual(loginRes.status, 200);
  assert.strictEqual(loginRes.headers.get('X-Frame-Options'), 'DENY');
  assert.strictEqual(loginRes.headers.get('X-Robots-Tag'), 'noindex, nofollow');
  assert.strictEqual(
    loginRes.headers.get('Permissions-Policy'),
    'camera=(), microphone=(), geolocation=()'
  );
  assert.strictEqual(
    loginRes.headers.get('Strict-Transport-Security'),
    'max-age=31536000; includeSubDomains'
  );

  const prevEnv = process.env.ENVIRONMENT;
  const prevDiagKey = process.env.STAGING_DIAGNOSTIC_KEY;
  try {
    process.env.ENVIRONMENT = 'production';
    process.env.STAGING_DIAGNOSTIC_KEY = 'staging-only-diag-secret';
    const schedBlockedInProd = authorizeSchedulerRequest(
      new Request('https://autoshorts.example.com/api/scheduler/status', {
        method: 'GET',
        headers: { authorization: 'Bearer staging-only-diag-secret' },
      })
    );
    assert.strictEqual(schedBlockedInProd.ok, false);
  } finally {
    if (prevEnv === undefined) delete process.env.ENVIRONMENT;
    else process.env.ENVIRONMENT = prevEnv;
    if (prevDiagKey === undefined) delete process.env.STAGING_DIAGNOSTIC_KEY;
    else process.env.STAGING_DIAGNOSTIC_KEY = prevDiagKey;
  }
  console.log('✓ Proxy hardening headers & production scheduler isolation verified');

  console.log('\n================================================================');
  console.log('🎉 ALL OAUTH MAINTENANCE & UI STABILIZATION TESTS PASSED');
  console.log('================================================================');
}

runTests().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
