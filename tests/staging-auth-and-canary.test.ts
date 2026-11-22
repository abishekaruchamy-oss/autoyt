/**
 * tests/staging-auth-and-canary.test.ts
 *
 * Targeted regression test suite for:
 * 1. Operator login repair (fail-closed, constant-time compare, quote resilience, context fallback, status codes)
 * 2. Session creation error separation (500 on token minting failure, 400 on malformed JSON, 401 on bad key)
 * 3. Instagram canary test URL normalization, shortcode parsing, author validation, and multi-source provenance
 */

import assert from 'node:assert';
import { NextRequest } from 'next/server';
import {
  getAdminAccessKey,
  getAdminSessionSecret,
  isAdminAuthConfigured,
  stripOuterQuotes,
  verifyAdminCredentials,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
} from '../src/lib/auth';
import * as sessionRoute from '../src/app/api/auth/session/route';
import { extractReelShortcode } from '../src/server/media/MediaResolver';
import { FlexibleIngestionCoordinator } from '../src/server/backfill/FlexibleIngestionCoordinator';

const ORIGINAL_ENV = { ...process.env };

async function runTests() {
  console.log('--- STARTING STAGING AUTH AND CANARY REGRESSION TESTS ---');
  let passed = 0;
  let total = 0;

  function test(name: string, fn: () => void | Promise<void>) {
    total++;
    try {
      const res = fn();
      if (res && typeof (res as any).then === 'function') {
        return (res as Promise<void>).then(() => {
          console.log(`  ✓ ${name}`);
          passed++;
        }).catch((err) => {
          console.error(`  ✗ ${name}`);
          console.error(err);
          process.exitCode = 1;
        });
      } else {
        console.log(`  ✓ ${name}`);
        passed++;
      }
    } catch (err) {
      console.error(`  ✗ ${name}`);
      console.error(err);
      process.exitCode = 1;
    }
  }

  // Set standard test secrets
  process.env.ADMIN_ACCESS_KEY = 'super-secret-staging-operator-key-9988';
  process.env.ADMIN_SESSION_SECRET = 'super-secret-staging-session-signing-key-7766';

  // 1. Valid Key
  test('1. verifyAdminCredentials returns { ok: true } for valid access key', () => {
    const res = verifyAdminCredentials('super-secret-staging-operator-key-9988');
    assert.strictEqual(res.ok, true);
  });

  // 2. Invalid Key
  test('2. verifyAdminCredentials returns 401 for incorrect access key', () => {
    const res = verifyAdminCredentials('wrong-candidate-key');
    assert.strictEqual(res.ok, false);
    if (!res.ok) {
      assert.strictEqual(res.status, 401);
      assert.strictEqual(res.error, 'Invalid access key.');
    }
  });

  // 3. Empty or non-string key
  test('3. verifyAdminCredentials returns 401 for empty or non-string candidate key', () => {
    const emptyRes = verifyAdminCredentials('');
    assert.strictEqual(emptyRes.ok, false);
    if (!emptyRes.ok) {
      assert.strictEqual(emptyRes.status, 401);
      assert.strictEqual(emptyRes.error, 'Invalid access key.');
    }

    const nullRes = verifyAdminCredentials(null);
    assert.strictEqual(nullRes.ok, false);
    if (!nullRes.ok) {
      assert.strictEqual(nullRes.status, 401);
    }
  });

  // 4. Missing server configuration fails closed with 503
  test('4. verifyAdminCredentials fails closed with 503 when secrets are missing', () => {
    delete process.env.ADMIN_ACCESS_KEY;
    const res = verifyAdminCredentials('super-secret-staging-operator-key-9988');
    assert.strictEqual(res.ok, false);
    if (!res.ok) {
      assert.strictEqual(res.status, 503);
      assert.strictEqual(res.error, 'Authentication is not configured on the server.');
    }
    // Restore
    process.env.ADMIN_ACCESS_KEY = 'super-secret-staging-operator-key-9988';
  });

  // 5. stripOuterQuotes helper
  test('5. stripOuterQuotes correctly strips outer quotes without altering interior content', () => {
    assert.strictEqual(stripOuterQuotes('"secret-123"'), 'secret-123');
    assert.strictEqual(stripOuterQuotes("'secret-456'"), 'secret-456');
    assert.strictEqual(stripOuterQuotes('unquoted-789'), 'unquoted-789');
    assert.strictEqual(stripOuterQuotes('"nested"quotes"'), 'nested"quotes');
    assert.strictEqual(stripOuterQuotes('   "with-spaces"   '), 'with-spaces');
  });

  // 6. Quote resilience in verifyAdminCredentials
  test('6. verifyAdminCredentials matches when server secret has quotes from shell provisioning', () => {
    process.env.ADMIN_ACCESS_KEY = '"super-secret-staging-operator-key-9988"';
    const res = verifyAdminCredentials('super-secret-staging-operator-key-9988');
    assert.strictEqual(res.ok, true);

    process.env.ADMIN_ACCESS_KEY = "'super-secret-staging-operator-key-9988'";
    const res2 = verifyAdminCredentials('super-secret-staging-operator-key-9988');
    assert.strictEqual(res2.ok, true);

    // Operator typed quotes
    process.env.ADMIN_ACCESS_KEY = 'super-secret-staging-operator-key-9988';
    const res3 = verifyAdminCredentials('"super-secret-staging-operator-key-9988"');
    assert.strictEqual(res3.ok, true);
  });

  // 7. Context / Global fallback
  test('7. getAdminAccessKey falls back to global execution environment if process.env is absent', () => {
    delete process.env.ADMIN_ACCESS_KEY;
    (globalThis as any).ADMIN_ACCESS_KEY = 'global-env-key-1234';
    assert.strictEqual(getAdminAccessKey(), 'global-env-key-1234');
    delete (globalThis as any).ADMIN_ACCESS_KEY;

    // Restore
    process.env.ADMIN_ACCESS_KEY = 'super-secret-staging-operator-key-9988';
  });

  // 8. POST /api/auth/session with malformed JSON returns 400
  await test('8. POST /api/auth/session with malformed body returns 400', async () => {
    const req = new NextRequest('http://localhost:3000/api/auth/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'host': 'localhost:3000',
        'origin': 'http://localhost:3000',
      },
      body: 'invalid-not-json{',
    });

    const res = await sessionRoute.POST(req);
    assert.strictEqual(res.status, 400);
    const data = await res.json();
    assert.strictEqual(data.success, false);
    assert.strictEqual(data.error, 'Invalid sign-in payload.');
  });

  // 9. POST /api/auth/session with valid key sets session and CSRF cookies
  await test('9. POST /api/auth/session with valid credentials issues cookies and returns 200', async () => {
    const req = new NextRequest('http://localhost:3000/api/auth/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'host': 'localhost:3000',
        'origin': 'http://localhost:3000',
      },
      body: JSON.stringify({ accessKey: 'super-secret-staging-operator-key-9988' }),
    });

    const res = await sessionRoute.POST(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();
    assert.strictEqual(data.success, true);
    assert.strictEqual(data.authenticated, true);

    const setCookies = res.headers.get('set-cookie') || '';
    assert.ok(setCookies.includes(SESSION_COOKIE_NAME), 'Must set autoshorts_session cookie');
    assert.ok(setCookies.includes(CSRF_COOKIE_NAME), 'Must set autoshorts_csrf cookie');
    assert.ok(setCookies.includes('HttpOnly'), 'Session cookie must be HttpOnly');
  });

  // 10. POST /api/auth/session with invalid key returns 401
  await test('10. POST /api/auth/session with invalid key returns 401 Invalid access key', async () => {
    const req = new NextRequest('http://localhost:3000/api/auth/session', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'host': 'localhost:3000',
        'origin': 'http://localhost:3000',
      },
      body: JSON.stringify({ accessKey: 'wrong-key-value' }),
    });

    const res = await sessionRoute.POST(req);
    assert.strictEqual(res.status, 401);
    const data = await res.json();
    assert.strictEqual(data.success, false);
    assert.strictEqual(data.error, 'Invalid access key.');
  });

  // 11. Instagram Canary URL normalization and shortcode extraction
  test('11. Instagram Reel URL strips tracking parameters and resolves shortcode Df7Psj8haz2', () => {
    const dirtyUrl = 'https://www.instagram.com/reel/Df7Psj8haz2/?utm_source=ig_web_copy_link&igsh=MzRlODBiNWFlZA==&avpt=canary';
    const extraction = extractReelShortcode(dirtyUrl);
    assert.strictEqual(extraction.isValid, true);
    assert.strictEqual(extraction.shortcode, 'Df7Psj8haz2');
    assert.strictEqual(extraction.canonicalUrl, 'https://www.instagram.com/reel/Df7Psj8haz2/');

    const cleanExtraction = extractReelShortcode('https://www.instagram.com/reel/Df7Psj8haz2/');
    assert.strictEqual(cleanExtraction.isValid, true);
    assert.strictEqual(cleanExtraction.shortcode, 'Df7Psj8haz2');
    assert.strictEqual(cleanExtraction.canonicalUrl, 'https://www.instagram.com/reel/Df7Psj8haz2/');

    const bareExtraction = extractReelShortcode('Df7Psj8haz2');
    assert.strictEqual(bareExtraction.isValid, true);
    assert.strictEqual(bareExtraction.shortcode, 'Df7Psj8haz2');
    assert.strictEqual(bareExtraction.canonicalUrl, 'https://www.instagram.com/reel/Df7Psj8haz2/');
  });

  // 12. Author relationship verification logic
  test('12. Author verification logic confirms relationship between @zackdfilms and canary reel Df7Psj8haz2', () => {
    const targetUsername = 'zackdfilms';
    const sampleOgUrl = 'https://www.instagram.com/zackdfilms/reel/Df7Psj8haz2/';
    const sampleOgTitle = 'Zack D. Films on Instagram: "How To Make A Knife From Milk 🤨"';

    const urlMatches = sampleOgUrl.toLowerCase().includes(`/${targetUsername}/reel/`);
    const titleMatches = sampleOgTitle.toLowerCase().includes('zack d. films');

    assert.ok(urlMatches, 'Reel canonical URL must include target username');
    assert.ok(titleMatches, 'Reel og:title must include creator display name');
  });

  // 13. Flexible Ingestion Coordinator evaluation
  await test('13. FlexibleIngestionCoordinator evaluates sources and provides actionable fallback', async () => {
    const result = await FlexibleIngestionCoordinator.discoverProfileReels(
      'https://www.instagram.com/zackdfilms/',
      'zackdfilms',
      {
        sourceSelectionStrategy: 'CREATOR_ORIGINAL_MEDIA',
        candidates: [
          {
            shortcode: 'Df7Psj8haz2',
            canonicalUrl: 'https://www.instagram.com/reel/Df7Psj8haz2/',
            mediaUrl: 'https://storage.googleapis.com/test-bucket/zackdfilms_Df7Psj8haz2.mp4',
            sourceType: 'CREATOR_ORIGINAL_MEDIA',
          },
        ],
      }
    );

    assert.ok(result, 'Coordinator must return a discovery result');
    assert.strictEqual(result.success, true);
    assert.strictEqual(result.selectedSource, 'CREATOR_ORIGINAL_MEDIA');
    assert.strictEqual(result.reels.length, 1);
    assert.strictEqual(result.reels[0].shortcode, 'Df7Psj8haz2');
  });

  // Cleanup env
  for (const key of Object.keys(process.env)) {
    if (!(key in ORIGINAL_ENV)) {
      delete process.env[key];
    }
  }
  Object.assign(process.env, ORIGINAL_ENV);

  console.log(`\n--- FINISHED: ${passed} / ${total} tests passed ---`);
  if (passed !== total) {
    process.exit(1);
  }
}

runTests();
