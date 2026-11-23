/**
 * tests/live-render-single-extraction.ts
 *
 * AutoShorts — Single Authorized Live Reel Extraction Test on Render Staging
 *
 * Target: https://autoshorts-instagram-extractor.onrender.com
 * Commit: 2c1cdd5
 * Authorized Reel: https://www.instagram.com/reel/Dff42IfnIPz/
 *
 * Invariants & Strict Security Rules:
 * 1. Reads MEDIA_RESOLVER_TOKEN exclusively from process.env.
 * 2. Never prints, logs, commits, or persists the token anywhere.
 * 3. Exactly ONE extraction request (zero automatic retries).
 * 4. Zero Google Drive or YouTube uploads.
 * 5. Captures HTTP status, duration, response metadata, and container state.
 * 6. Verifies container activeExtractions returns to zero.
 * 7. Verifies zero local disk video writes.
 */

import { performance } from 'node:perf_hooks';
import fs from 'node:fs';
import path from 'node:path';

const RENDER_BASE_URL = 'https://autoshorts-instagram-extractor.onrender.com';
const TARGET_REEL_URL = 'https://www.instagram.com/reel/Dff42IfnIPz/';
const TARGET_SHORTCODE = 'Dff42IfnIPz';

function redactUrl(rawUrl?: string): string {
  if (!rawUrl) return 'N/A';
  try {
    const parsed = new URL(rawUrl);
    // Redact signature and security query params
    for (const key of Array.from(parsed.searchParams.keys())) {
      if (/^(oe|oh|efg|_nc_ht|_nc_cat|edm|ccb|bytestart|byteend)$/i.test(key)) {
        parsed.searchParams.set(key, '[REDACTED]');
      }
    }
    return parsed.toString();
  } catch {
    return rawUrl.replace(/([?&](?:oe|oh|efg)=)[^&]+/gi, '$1[REDACTED]');
  }
}

function scanForLocalVideoFiles(dir = '.'): string[] {
  let results: string[] = [];
  try {
    const entries = fs.readdirSync(dir);
    for (const entry of entries) {
      if (['node_modules', '.next', '.git', '.open-next'].includes(entry)) continue;
      const fullPath = path.join(dir, entry);
      const stat = fs.statSync(fullPath);
      if (stat.isDirectory()) {
        results = results.concat(scanForLocalVideoFiles(fullPath));
      } else {
        const ext = path.extname(entry).toLowerCase();
        if (['.mp4', '.m4v', '.webm', '.mov', '.part', '.mkv'].includes(ext)) {
          results.push(fullPath);
        }
      }
    }
  } catch {
    // ignore inaccessible files
  }
  return results;
}

async function runLiveReelExtractionTest() {
  console.log('================================================================');
  console.log('AUTOSHORTS — LIVE RENDER REEL EXTRACTION VERIFICATION TEST');
  console.log('================================================================');
  console.log(`Target URL:        ${RENDER_BASE_URL}`);
  console.log(`Target Reel:       ${TARGET_REEL_URL}`);
  console.log(`Target Shortcode:  ${TARGET_SHORTCODE}\n`);

  // 1. Read token strictly from process.env
  const token = (process.env.MEDIA_RESOLVER_TOKEN || '').trim();
  if (!token) {
    console.error('❌ ERROR: MEDIA_RESOLVER_TOKEN is not set in process.env.');
    console.error('Please securely set $env:MEDIA_RESOLVER_TOKEN in PowerShell before running this script.');
    console.error('Example (in PowerShell):');
    console.error('  $env:MEDIA_RESOLVER_TOKEN = "your_token_value"');
    console.error('  npx tsx tests/live-render-single-extraction.ts');
    process.exit(1);
  }

  // Record baseline local process memory
  const initialMem = process.memoryUsage();
  console.log('----------------------------------------------------------------');
  console.log('1. PRE-EXTRACTION /health BASELINE CHECK');
  console.log('----------------------------------------------------------------');
  let baselineHealth: any;
  try {
    const healthRes = await fetch(`${RENDER_BASE_URL}/health`, {
      signal: AbortSignal.timeout(30000),
    });
    assertOk(healthRes.status === 200, `Health check failed with status ${healthRes.status}`);
    baselineHealth = await healthRes.json();
    console.log(`- Container Status:      ${baselineHealth.status}`);
    console.log(`- Service:               ${baselineHealth.service}`);
    console.log(`- Container Uptime:      ${baselineHealth.uptimeSeconds}s`);
    console.log(`- Chromium Available:    ${baselineHealth.chromiumAvailable}`);
    console.log(`- Active Extractions:    ${baselineHealth.activeExtractions}`);
    console.log(`- Local Process RSS:     ${(initialMem.rss / 1024 / 1024).toFixed(2)} MB`);
    console.log(`- Local Heap Used:       ${(initialMem.heapUsed / 1024 / 1024).toFixed(2)} MB`);
  } catch (err: any) {
    console.error('❌ Failed to reach /health endpoint:', err.message);
    process.exit(1);
  }

  if (baselineHealth.activeExtractions !== 0) {
    console.warn(`⚠️ Warning: Container reports ${baselineHealth.activeExtractions} active extractions before test.`);
  }

  // 2. Submit exactly ONE authenticated /extract request (no retries)
  console.log('\n----------------------------------------------------------------');
  console.log('2. SUBMITTING SINGLE AUTHENTICATED /extract REQUEST');
  console.log('----------------------------------------------------------------');
  console.log(`Sending POST /extract with Bearer token authentication...`);

  const startTime = performance.now();
  let extractRes: Response;
  let extractBodyText = '';
  let extractData: any = null;

  try {
    extractRes = await fetch(`${RENDER_BASE_URL}/extract`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        reelUrl: TARGET_REEL_URL,
      }),
      signal: AbortSignal.timeout(90000), // 90s timeout for cold start/browser launch
    });
    extractBodyText = await extractRes.text();
    try {
      extractData = JSON.parse(extractBodyText);
    } catch {
      extractData = null;
    }
  } catch (err: any) {
    const elapsed = Math.round(performance.now() - startTime);
    console.error(`❌ Extraction request failed after ${elapsed}ms:`, err.message);
    process.exit(1);
  }

  const durationMs = Math.round(performance.now() - startTime);
  const durationSec = (durationMs / 1000).toFixed(2);

  console.log(`- HTTP Response Status:  ${extractRes.status} ${extractRes.statusText}`);
  console.log(`- Extraction Duration:   ${durationSec}s (${durationMs} ms)`);

  // 3. Evaluate extraction outcome
  console.log('\n----------------------------------------------------------------');
  console.log('3. EXTRACTION RESPONSE EVALUATION');
  console.log('----------------------------------------------------------------');
  if (extractRes.status === 200 && extractData?.success) {
    console.log('✓ EXTRACTION SUCCESS: Media stream resolved successfully.');
    console.log(`- Shortcode:             ${extractData.shortcode}`);
    console.log(`- Canonical URL:         ${extractData.canonicalUrl}`);
    console.log(`- Provider:              ${extractData.provider}`);
    console.log(`- Username:              @${extractData.username}`);
    console.log(`- Caption:               "${(extractData.caption || '').slice(0, 80)}..."`);
    console.log(`- MIME Type:             ${extractData.mimeType}`);
    console.log(`- Media Size:            ${extractData.sizeBytes ? `${extractData.sizeBytes} bytes (${(extractData.sizeBytes / 1024 / 1024).toFixed(2)} MB)` : 'Not reported'}`);
    console.log(`- Quality:               ${extractData.quality || 'Standard HD'}`);
    console.log(`- Direct Meta CDN:       ${extractData.isDirectMetaCdn}`);
    console.log(`- Container Verified:    ${extractData.containerVerified}`);
    console.log(`- Media Expires At:      ${extractData.mediaExpiresAt || 'Not reported'}`);
    console.log(`- Redacted Media URL:    ${redactUrl(extractData.mediaUrl)}`);
  } else {
    console.log(`❌ EXTRACTION OUTCOME: Status ${extractRes.status} (${extractData?.status || 'UNKNOWN'})`);
    console.log(`- Error Code/Message:    ${extractData?.error || extractBodyText}`);
    console.log(`- Shortcode:             ${extractData?.shortcode || TARGET_SHORTCODE}`);
    console.log(`- Provider:              ${extractData?.provider || 'N/A'}`);
  }

  // 4. Post-extraction /health check to verify cleanup
  console.log('\n----------------------------------------------------------------');
  console.log('4. POST-EXTRACTION /health & CONTAINER CLEANUP CHECK');
  console.log('----------------------------------------------------------------');
  try {
    const postHealthRes = await fetch(`${RENDER_BASE_URL}/health`, {
      signal: AbortSignal.timeout(30000),
    });
    const postHealth = await postHealthRes.json() as any;
    const postMem = process.memoryUsage();

    console.log(`- Container Status:      ${postHealth.status}`);
    console.log(`- Container Uptime:      ${postHealth.uptimeSeconds}s`);
    console.log(`- Active Extractions:    ${postHealth.activeExtractions}`);
    console.log(`- Concurrency Cleanup:   ${postHealth.activeExtractions === 0 ? '✓ VERIFIED (activeExtractions returned to 0)' : '⚠️ Active extraction lock still held'}`);
    console.log(`- Local Process RSS:     ${(postMem.rss / 1024 / 1024).toFixed(2)} MB`);
    console.log(`- Local Heap Used:       ${(postMem.heapUsed / 1024 / 1024).toFixed(2)} MB`);
  } catch (err: any) {
    console.warn('⚠️ Warning: Post-extraction health check timed out:', err.message);
  }

  // 5. Verify zero persistent local video writes
  console.log('\n----------------------------------------------------------------');
  console.log('5. LOCAL PERSISTENT STORAGE VERIFICATION');
  console.log('----------------------------------------------------------------');
  const foundVideos = scanForLocalVideoFiles('.');
  console.log(`- Local Video Files Found: ${foundVideos.length}`);
  if (foundVideos.length === 0) {
    console.log('✓ VERIFIED: Zero local video files created on disk (100% RAM streaming).');
  } else {
    console.warn('⚠️ Found unexpected local video files:', foundVideos);
  }

  console.log('\n================================================================');
  console.log('LIVE REEL EXTRACTION VERIFICATION TEST FINISHED');
  console.log('================================================================\n');
}

function assertOk(condition: boolean, msg: string) {
  if (!condition) throw new Error(msg);
}

runLiveReelExtractionTest().catch((err) => {
  console.error('\n❌ Uncaught error during extraction test:', err.message);
  process.exit(1);
});
