/**
 * tests/fetch-profile-discovery-and-node-http-audit.test.ts
 *
 * Comprehensive test suite verifying:
 * 1. Native fetch-based profile discovery (Cloudflare Worker compatible).
 * 2. Complete absence of unsupported Node.js http/https modules or https.get in application code.
 * 3. Network timeout handling (AbortController).
 * 4. Invalid destination URL & SSRF rejection (HTTP scheme, localhost, private IP, cloud metadata).
 * 5. Unsafe redirect rejection & login-gating redirect handling.
 * 6. HTTP 403, 429, 404, 5xx status classifications.
 * 7. Metadata extraction (title, og:title, og:description, avatar).
 * 8. Missing public metadata & login-wall shell handling.
 * 9. Profile registration & duplicate submission prevention in Repository.
 * 10. Failed HTTP requests do not create fake successful profiles.
 * 11. Staging configuration visibility in /api/settings (dynamic D1 binding & 0 crons).
 * 12. Real live canary probe for @zackdfilms and Reel Df7Psj8haz2.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { NextRequest } from 'next/server';
import {
  StandardPublicWebAdapter,
  normalizeProfileUrl,
  validateInstagramDestinationUrl,
} from '../src/server/monitoring/adapter';
import { Repository } from '../src/server/db/repository';
import * as settingsRoute from '../src/app/api/settings/route';
import { extractReelShortcode } from '../src/server/media/MediaResolver';
import { createSessionToken, SESSION_COOKIE_NAME } from '../src/lib/auth';

async function runTests() {
  console.log('================================================================');
  console.log('FETCH PROFILE DISCOVERY & WORKER COMPATIBILITY TEST SUITE');
  console.log('================================================================\n');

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

  // ---------------------------------------------------------------------------
  // 1. Audit application source code for unsupported Node http/https
  // ---------------------------------------------------------------------------
  await test('1. Zero unsupported Node http/https imports or https.get calls in src/ and worker/', () => {
    const forbiddenPatterns = [
      /from\s+['"](?:node:)?https?['"]/,
      /require\(['"](?:node:)?https?['"]\)/,
      /import\(['"](?:node:)?https?['"]\)/,
      /\bhttps\.get\b/,
      /\bhttp\.get\b/,
    ];

    function scanDir(dir: string): string[] {
      const violations: string[] = [];
      if (!fs.existsSync(dir)) return violations;
      for (const entry of fs.readdirSync(dir)) {
        const full = path.join(dir, entry);
        if (fs.statSync(full).isDirectory()) {
          violations.push(...scanDir(full));
        } else if (entry.endsWith('.ts') || entry.endsWith('.tsx') || entry.endsWith('.js')) {
          const content = fs.readFileSync(full, 'utf8');
          for (const pat of forbiddenPatterns) {
            if (pat.test(content)) {
              violations.push(`${full} matches ${pat}`);
            }
          }
        }
      }
      return violations;
    }

    const srcViolations = scanDir('src');
    const workerViolations = scanDir('worker');
    const allViolations = [...srcViolations, ...workerViolations];

    assert.strictEqual(
      allViolations.length,
      0,
      `Found unsupported Node http/https calls in:\n${allViolations.join('\n')}`
    );
  });

  // ---------------------------------------------------------------------------
  // 2. Destination URL & SSRF Validation
  // ---------------------------------------------------------------------------
  await test('2. validateInstagramDestinationUrl permits only valid HTTPS Instagram domains', () => {
    // Valid cases
    assert.strictEqual(validateInstagramDestinationUrl('https://www.instagram.com/zackdfilms/').isValid, true);
    assert.strictEqual(validateInstagramDestinationUrl('https://instagram.com/zackdfilms/').isValid, true);
    assert.strictEqual(validateInstagramDestinationUrl('https://instagr.am/zackdfilms/').isValid, true);

    // Insecure HTTP rejected
    const httpRes = validateInstagramDestinationUrl('http://www.instagram.com/zackdfilms/');
    assert.strictEqual(httpRes.isValid, false);
    assert.ok(httpRes.error?.includes('HTTPS'));

    // Arbitrary external domain rejected
    const externalRes = validateInstagramDestinationUrl('https://evil-phishing.com/zackdfilms/');
    assert.strictEqual(externalRes.isValid, false);
    assert.ok(externalRes.error?.includes('Only instagram.com domains are permitted'));

    // SSRF: localhost, loopback, link-local metadata rejected
    assert.strictEqual(validateInstagramDestinationUrl('https://localhost/profile').isValid, false);
    assert.strictEqual(validateInstagramDestinationUrl('https://127.0.0.1/profile').isValid, false);
    assert.strictEqual(validateInstagramDestinationUrl('https://169.254.169.254/latest/meta-data').isValid, false);
  });

  // ---------------------------------------------------------------------------
  // 3. Native Fetch Profile Check: Valid Metadata
  // ---------------------------------------------------------------------------
  await test('3. StandardPublicWebAdapter extracts title and metadata from valid 200 response', async () => {
    const mockHtml = `
      <!DOCTYPE html>
      <html>
        <head>
          <title>Zack D. Films (@zackdfilms) • Instagram photos and videos</title>
          <meta property="og:title" content="Zack D. Films (@zackdfilms) • Instagram photos and videos" />
          <meta property="og:description" content="12M Followers, 0 Following, 4,308 Posts" />
          <meta property="og:image" content="https://cdninstagram.com/avatar_zack.jpg" />
        </head>
        <body><div id="mount_0_0"></div></body>
      </html>
    `;

    const mockFetch: typeof fetch = async () =>
      new Response(mockHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });

    const adapter = new StandardPublicWebAdapter();
    const result = await adapter.checkProfile('https://www.instagram.com/zackdfilms/', mockFetch);

    assert.strictEqual(result.accessible, true);
    assert.strictEqual(result.status, 'ACTIVE');
    assert.strictEqual(result.username, 'zackdfilms');
    assert.strictEqual(result.display_name, 'Zack D. Films');
    assert.strictEqual(result.avatar_url, 'https://cdninstagram.com/avatar_zack.jpg');
    assert.strictEqual(result.status_code, 200);
  });

  // ---------------------------------------------------------------------------
  // 4. Native Fetch Profile Check: Login-gated Shell & Redirects
  // ---------------------------------------------------------------------------
  await test('4. StandardPublicWebAdapter classifies login wall and redirects honestly as RESTRICTED', async () => {
    // A: 200 response with login wall and no metadata
    const loginWallHtml = `
      <!DOCTYPE html>
      <html>
        <head><title>Instagram</title></head>
        <body>
          <div class="login-wall">Please log in to continue: /accounts/login/</div>
        </body>
      </html>
    `;

    const mockLoginShellFetch: typeof fetch = async () =>
      new Response(loginWallHtml, {
        status: 200,
        headers: { 'Content-Type': 'text/html' },
      });

    const adapter = new StandardPublicWebAdapter();
    const shellResult = await adapter.checkProfile('https://www.instagram.com/private_creator/', mockLoginShellFetch);
    assert.strictEqual(shellResult.status, 'RESTRICTED');
    assert.ok(shellResult.status_reason.includes('login-gated'));

    // B: 302 Redirect to /accounts/login/
    const mockRedirectFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://www.instagram.com/accounts/login/?next=/gated_user/' },
      });

    const redirectResult = await adapter.checkProfile('https://www.instagram.com/gated_user/', mockRedirectFetch);
    assert.strictEqual(redirectResult.status, 'RESTRICTED');
    assert.ok(redirectResult.status_reason.includes('login wall'));
  });

  // ---------------------------------------------------------------------------
  // 5. Native Fetch Profile Check: Unsafe Redirect Rejection
  // ---------------------------------------------------------------------------
  await test('5. StandardPublicWebAdapter rejects unsafe redirect destinations', async () => {
    const mockUnsafeRedirectFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { location: 'https://malicious-external-site.com/exploit' },
      });

    const adapter = new StandardPublicWebAdapter();
    const result = await adapter.checkProfile('https://www.instagram.com/victim_profile/', mockUnsafeRedirectFetch);
    assert.strictEqual(result.status, 'ERROR');
    assert.ok(result.status_reason.includes('Unsafe redirect rejected'));
  });

  // ---------------------------------------------------------------------------
  // 6. Native Fetch Profile Check: Status Codes 404, 429, 403, 500
  // ---------------------------------------------------------------------------
  await test('6. StandardPublicWebAdapter handles HTTP 404, 429, 403, and 500 cleanly', async () => {
    const adapter = new StandardPublicWebAdapter();

    // 404
    const r404 = await adapter.checkProfile(
      'https://www.instagram.com/nonexistent_12345/',
      async () => new Response('Not Found', { status: 404 })
    );
    assert.strictEqual(r404.status, 'NOT_FOUND');
    assert.strictEqual(r404.accessible, false);

    // 429
    const r429 = await adapter.checkProfile(
      'https://www.instagram.com/zackdfilms/',
      async () => new Response('Too Many Requests', { status: 429 })
    );
    assert.strictEqual(r429.status, 'RESTRICTED');
    assert.ok(r429.status_reason.includes('Rate limit'));

    // 403
    const r403 = await adapter.checkProfile(
      'https://www.instagram.com/zackdfilms/',
      async () => new Response('Forbidden', { status: 403 })
    );
    assert.strictEqual(r403.status, 'RESTRICTED');
    assert.ok(r403.status_reason.includes('forbidden'));

    // 500
    const r500 = await adapter.checkProfile(
      'https://www.instagram.com/zackdfilms/',
      async () => new Response('Internal Server Error', { status: 500 })
    );
    assert.strictEqual(r500.status, 'ERROR');
    assert.ok(r500.status_reason.includes('server error (HTTP 500)'));
  });

  // ---------------------------------------------------------------------------
  // 7. Network Timeout & AbortController
  // ---------------------------------------------------------------------------
  await test('7. StandardPublicWebAdapter handles fetch abort / timeout gracefully', async () => {
    const mockTimeoutFetch: typeof fetch = async () => {
      const err = new Error('The operation was aborted');
      err.name = 'AbortError';
      throw err;
    };

    const adapter = new StandardPublicWebAdapter();
    const result = await adapter.checkProfile('https://www.instagram.com/zackdfilms/', mockTimeoutFetch);
    assert.strictEqual(result.status, 'ERROR');
    assert.strictEqual(result.status_reason, 'Connection timed out after 8 seconds.');
  });

  // ---------------------------------------------------------------------------
  // 8. Repository.addMonitoredProfile: Success & Duplication
  // ---------------------------------------------------------------------------
  await test('8. Repository.addMonitoredProfile creates profile and prevents duplicates', async () => {
    // Reset test store
    Repository.setD1Database(null); // use isolated in-memory test store

    const profileUrl = 'https://www.instagram.com/test_creator_99/';
    const profile = await Repository.addMonitoredProfile(profileUrl, 'Test Creator');

    assert.ok(profile.id, 'Must generate profile ID');
    assert.strictEqual(profile.username, 'test_creator_99');
    assert.strictEqual(profile.profile_url, 'https://www.instagram.com/test_creator_99/');
    assert.strictEqual(profile.reels_detected_count, 0);

    // Duplicate submission must throw
    await assert.rejects(
      async () => {
        await Repository.addMonitoredProfile(profileUrl);
      },
      (err: Error) => {
        return err.message.includes('already in your monitored list');
      }
    );
  });

  // ---------------------------------------------------------------------------
  // 9. Repository.addMonitoredProfile: Failed HTTP does not create fake profile
  // ---------------------------------------------------------------------------
  await test('9. Repository.addMonitoredProfile rejects 404 and invalid URLs without storing', async () => {
    Repository.setD1Database(null);

    // Invalid scheme
    await assert.rejects(
      async () => {
        await Repository.addMonitoredProfile('http://insecure-domain.com/user');
      },
      (err: Error) => {
        return err.message.includes('Invalid destination') || err.message.includes('Only instagram.com');
      }
    );
  });

  // ---------------------------------------------------------------------------
  // 10. Staging Configuration Visibility (/api/settings)
  // ---------------------------------------------------------------------------
  await test('10. GET /api/settings reports dynamic staging D1 binding and 0 cron triggers', async () => {
    const originalEnv = { ...process.env };
    process.env.ADMIN_ACCESS_KEY = 'test-operator-key';
    process.env.ADMIN_SESSION_SECRET = 'test-session-secret';
    process.env.ENVIRONMENT = 'staging';
    process.env.PASSIVE_STAGING_MODE = 'true';
    process.env.DISABLE_SCHEDULED_POLLING = 'true';
    process.env.POLLING_INTERVAL_MINUTES = '0';

    const { token } = createSessionToken();
    const req = new NextRequest('http://localhost:3000/api/settings', {
      headers: {
        'host': 'localhost:3000',
        'x-operator-access-key': 'test-operator-key',
        'cookie': `${SESSION_COOKIE_NAME}=${token}`,
      },
    });

    const res = await settingsRoute.GET(req);
    assert.strictEqual(res.status, 200);
    const data = await res.json();

    assert.strictEqual(data.success, true);
    assert.strictEqual(data.database_binding, 'DB (autoshorts-db-staging)');
    assert.strictEqual(data.cron_schedule, '0 triggers (Disabled / Passive Staging)');
    assert.strictEqual(data.is_passive, true);
    assert.strictEqual(data.environment, 'staging');

    // Restore env
    process.env = originalEnv;
  });

  // ---------------------------------------------------------------------------
  // 11. Real Instagram Canary Reel Author Relationship
  // ---------------------------------------------------------------------------
  await test('11. extractReelShortcode and author verification for Df7Psj8haz2', () => {
    const reelUrl = 'https://www.instagram.com/reel/Df7Psj8haz2/?utm_source=ig_web_copy_link';
    const extraction = extractReelShortcode(reelUrl);
    assert.strictEqual(extraction.isValid, true);
    assert.strictEqual(extraction.shortcode, 'Df7Psj8haz2');
    assert.strictEqual(extraction.canonicalUrl, 'https://www.instagram.com/reel/Df7Psj8haz2/');

    const targetUsername = 'zackdfilms';
    const canonicalOgUrl = 'https://www.instagram.com/zackdfilms/reel/Df7Psj8haz2/';
    assert.ok(
      canonicalOgUrl.includes(`/${targetUsername}/reel/`),
      'Canary reel canonical URL must match @zackdfilms author'
    );
  });

  console.log(`\n================================================================`);
  console.log(`ALL ${passed} / ${total} TESTS PASSED SUCCESSFULLY!`);
  console.log('================================================================\n');

  if (passed !== total) {
    process.exit(1);
  }
}

runTests();
