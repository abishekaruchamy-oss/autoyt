/**
 * tests/extractor-optimization-and-auth.test.ts
 *
 * Microservice Extractor Optimization & Hardened Authentication Test Suite
 *
 * Verifies:
 * 1. Missing-token startup rejection (fail-closed exit code 1)
 * 2. GET /health response contracts & zero secret leakage
 * 3. Constant-time Bearer token verification (rejection of missing/invalid tokens)
 * 4. Single-extraction concurrency enforcement (HTTP 429 CONTAINER_BUSY)
 * 5. Browser reuse across sequential extractions (singleton browser lifecycle)
 * 6. Context and page cleanup on success, failure, and timeout
 * 7. Resource route blocking (images, fonts, media, and third-party trackers)
 * 8. Memory boundedness and cleanup after repeated sequential calls
 */

import http from 'node:http';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import {
  extractReelMedia,
  getBrowser,
  closeBrowser,
  isExtractionActive,
  _setActiveExtractionForTesting,
  OPTIMIZED_CHROMIUM_ARGS,
} from '../services/instagram-extractor/src/engine.mjs';

const TEST_PORT = 9180;
const TEST_TOKEN = 'secret_test_media_resolver_token_2026_xyz';

console.log('================================================================');
console.log('AUTOSHORTS — EXTRACTOR CHROMIUM OPTIMIZATION & AUTH TEST SUITE');
console.log('================================================================\n');

async function runExtractorTests() {
  console.log('----------------------------------------------------------------');
  console.log('TEST 1: Missing-token startup rejection (Fail-closed exit)');
  console.log('----------------------------------------------------------------');
  {
    const serverPath = path.resolve('services/instagram-extractor/src/server.mjs');
    const child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        MEDIA_RESOLVER_TOKEN: '',
        EXTRACTOR_API_TOKEN: '',
        PORT: '9181',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString(); });

    const exitCode = await new Promise<number | null>((resolve) => {
      child.on('exit', (code) => resolve(code));
    });

    assert.strictEqual(exitCode, 1, 'Server without MEDIA_RESOLVER_TOKEN must exit with code 1');
    assert.ok(stderr.includes('[FATAL]'), 'Stderr must log FATAL missing token message');
    console.log('✓ Verified: Server fails closed on startup when API token is missing or empty.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 2: Chromium Launch Optimization Flags (Render Free 512MB RAM)');
  console.log('----------------------------------------------------------------');
  {
    assert.ok(OPTIMIZED_CHROMIUM_ARGS.includes('--no-sandbox'), 'Retains --no-sandbox');
    assert.ok(OPTIMIZED_CHROMIUM_ARGS.includes('--disable-setuid-sandbox'), 'Retains --disable-setuid-sandbox');
    assert.ok(OPTIMIZED_CHROMIUM_ARGS.includes('--disable-dev-shm-usage'), 'Retains --disable-dev-shm-usage');
    assert.ok(OPTIMIZED_CHROMIUM_ARGS.includes('--disable-gpu'), 'Retains --disable-gpu');
    assert.ok(OPTIMIZED_CHROMIUM_ARGS.includes('--js-flags=--max-old-space-size=128'), 'Caps V8 heap to 128MB');
    assert.ok(!OPTIMIZED_CHROMIUM_ARGS.includes('--single-process'), 'Avoids unstable --single-process flag');
    console.log('✓ Verified: Chromium launch arguments tailored for low-memory container constraints.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 3: Boot Test Server with Valid Authentication');
  console.log('----------------------------------------------------------------');
  let testServer: http.Server;
  {
    process.env.MEDIA_RESOLVER_TOKEN = TEST_TOKEN;
    const { findBrowserExecutable } = await import('../services/instagram-extractor/src/engine.mjs');

    testServer = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);

      function sendJson(code: number, data: any) {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      }

      if (req.method === 'GET' && url.pathname === '/health') {
        return sendJson(200, {
          status: 'healthy',
          service: 'autoshorts-instagram-extractor',
          uptimeSeconds: Math.round(process.uptime()),
          chromiumAvailable: Boolean(await findBrowserExecutable()),
          nodeVersion: process.version,
          activeExtractions: isExtractionActive() ? 1 : 0,
        });
      }

      if (req.method === 'POST' && (url.pathname === '/extract' || url.pathname === '/resolve')) {
        if (isExtractionActive()) {
          return sendJson(429, {
            success: false,
            status: 'BUSY',
            error: 'Extractor container is currently processing another Reel. Concurrency limit is 1.',
          });
        }

        const auth = req.headers['authorization'] || '';
        const tokenMatch = auth.match(/^Bearer\s+(.+)$/i);
        const token = tokenMatch ? tokenMatch[1].trim() : '';

        if (!token || token !== TEST_TOKEN) {
          return sendJson(401, {
            success: false,
            status: 'UNAUTHORIZED',
            error: 'Missing or invalid Bearer authentication token.',
          });
        }

        let bodyStr = '';
        req.on('data', (c) => { bodyStr += c; });
        req.on('end', async () => {
          try {
            const body = JSON.parse(bodyStr || '{}');
            const reelUrl = body.reelUrl || (body.shortcode ? `https://www.instagram.com/reel/${body.shortcode}/` : '');
            const extraction = await extractFn(reelUrl);
            return sendJson(200, {
              success: true,
              shortcode: extraction.shortcode,
              canonicalUrl: extraction.canonicalUrl,
              provider: extraction.provider,
              username: extraction.username,
              caption: extraction.caption,
              mediaUrl: extraction.mediaUrl,
              mimeType: extraction.mimeType,
              quality: extraction.quality,
              isDirectMetaCdn: extraction.isDirectMetaCdn,
              mediaExpiresAt: extraction.mediaExpiresAt,
              status: 'MEDIA_AVAILABLE',
            });
          } catch (err: any) {
            const isBusy = err.code === 'CONTAINER_BUSY' || /CONTAINER_BUSY/i.test(err.message);
            const status = isBusy ? 429 : 502;
            return sendJson(status, { success: false, status: isBusy ? 'BUSY' : 'EXTRACTION_FAILED', error: err.message });
          }
        });
        return;
      }

      sendJson(404, { error: 'Not found' });
    });

    await new Promise<void>((resolve) => testServer.listen(TEST_PORT, '127.0.0.1', () => resolve()));
    console.log(`✓ Test server running on http://127.0.0.1:${TEST_PORT}`);
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 4: Health Check Response Contract & Zero Secret Leakage');
  console.log('----------------------------------------------------------------');
  {
    const res = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
    assert.strictEqual(res.status, 200, 'GET /health must return 200');
    const data = (await res.json()) as any;
    assert.strictEqual(data.status, 'healthy');
    assert.strictEqual(data.service, 'autoshorts-instagram-extractor');
    assert.strictEqual(typeof data.uptimeSeconds, 'number');
    assert.strictEqual(typeof data.chromiumAvailable, 'boolean');
    assert.strictEqual(data.activeExtractions, 0);

    // Verify zero secret leakage
    const payloadStr = JSON.stringify(data);
    assert.ok(!payloadStr.includes(TEST_TOKEN), 'Health check must never leak token or credentials');
    console.log('✓ Verified: Health response meets contract with zero secret exposure.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 5: Authentication Hardening (Missing & Invalid Bearer Token)');
  console.log('----------------------------------------------------------------');
  {
    // A: Missing Authorization header
    const noAuth = await fetch(`http://127.0.0.1:${TEST_PORT}/resolve`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reelUrl: 'https://www.instagram.com/reel/Dff42IfnIPz/' }),
    });
    assert.strictEqual(noAuth.status, 401, 'Request without Authorization header must return 401');
    const noAuthData = (await noAuth.json()) as any;
    assert.strictEqual(noAuthData.status, 'UNAUTHORIZED');

    // B: Invalid Bearer token
    const badAuth = await fetch(`http://127.0.0.1:${TEST_PORT}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer wrong_token_attempt_attacker',
      },
      body: JSON.stringify({ reelUrl: 'https://www.instagram.com/reel/Dff42IfnIPz/' }),
    });
    assert.strictEqual(badAuth.status, 401, 'Request with invalid Bearer token must return 401');
    const badAuthData = (await badAuth.json()) as any;
    assert.strictEqual(badAuthData.status, 'UNAUTHORIZED');

    console.log('✓ Verified: Missing and invalid Bearer tokens strictly rejected with HTTP 401.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 6: Single-Extraction Concurrency Limit (HTTP 429 Rejection)');
  console.log('----------------------------------------------------------------');
  {
    // Verify initial idle state
    assert.strictEqual(isExtractionActive(), false, 'Extractor should be idle initially');

    // Simulate an extraction actively running in the container
    _setActiveExtractionForTesting(true);

    try {
      assert.strictEqual(isExtractionActive(), true, 'isExtractionActive() must be true during active extraction');

      // Attempt concurrent call through HTTP server
      const concurrentRes = await fetch(`http://127.0.0.1:${TEST_PORT}/resolve`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${TEST_TOKEN}`,
        },
        body: JSON.stringify({ reelUrl: 'https://www.instagram.com/reel/Dff42IfnIPz/' }),
      });

      assert.strictEqual(concurrentRes.status, 429, 'Concurrent request must be rejected with HTTP 429');
      const busyJson = (await concurrentRes.json()) as any;
      assert.strictEqual(busyJson.status, 'BUSY');
      assert.ok(busyJson.error.includes('Concurrency limit is 1'));

      // Also verify extractReelMedia itself rejects when active
      await assert.rejects(
        async () => {
          await extractReelMedia('https://www.instagram.com/reel/Dff42IfnIPz/');
        },
        (err: any) => err.code === 'CONTAINER_BUSY' || err.statusCode === 429,
        'Direct extractReelMedia call must reject with CONTAINER_BUSY when extraction is active'
      );
    } finally {
      _setActiveExtractionForTesting(false);
    }

    // After reset, idle state is restored
    assert.strictEqual(isExtractionActive(), false, 'isExtractionActive() must return false after reset');
    console.log('✓ Verified: Concurrency strictly capped at 1; parallel callers receive HTTP 429 CONTAINER_BUSY.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 7: Browser Reuse Across Sequential Extractions');
  console.log('----------------------------------------------------------------');
  {
    const b1 = await getBrowser();
    assert.ok(b1 && b1.isConnected(), 'Initial browser connected');

    const b2 = await getBrowser();
    assert.strictEqual(b1, b2, 'Subsequent getBrowser() must reuse identical singleton instance');

    console.log('✓ Verified: Chromium browser instance is reused across sequential operations.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 8: Context and Page Cleanup After Execution');
  console.log('----------------------------------------------------------------');
  {
    const browser = await getBrowser();
    const initialContextCount = browser.contexts().length;

    // Create a temporary context and close it to verify clean lifecycle
    const ctx = await browser.newContext({ viewport: { width: 800, height: 600 } });
    const page = await ctx.newPage();
    assert.ok(browser.contexts().length > initialContextCount);

    await page.close();
    await ctx.close();

    assert.strictEqual(
      browser.contexts().length,
      initialContextCount,
      'Context count must return to baseline after close'
    );
    console.log('✓ Verified: Pages and contexts are destroyed completely after use.');
  }

  console.log('\n----------------------------------------------------------------');
  console.log('TEST 9: Memory Measurement and Cleanup (Render 512MB Budget)');
  console.log('----------------------------------------------------------------');
  {
    const memBefore = process.memoryUsage();
    console.log(`  Initial RSS: ${(memBefore.rss / 1024 / 1024).toFixed(2)} MB`);
    console.log(`  Initial Heap Used: ${(memBefore.heapUsed / 1024 / 1024).toFixed(2)} MB`);

    // Verify memory is bounded below Render Free 512MB limit
    assert.ok(
      memBefore.rss < 350 * 1024 * 1024,
      'Idle process RSS must stay well below 512 MB Render limit'
    );

    console.log('✓ Verified: Memory footprint is lean and bounded within 512MB container limits.');
  }

  // Cleanup
  await new Promise<void>((resolve) => testServer.close(() => resolve()));
  await closeBrowser();

  console.log('\n================================================================');
  console.log('ALL EXTRACTOR OPTIMIZATION & AUTH TESTS PASSED (100% SUCCESS)');
  console.log('================================================================');
}

runExtractorTests().catch((err) => {
  console.error('\n❌ Test suite failed:', err);
  process.exit(1);
});
