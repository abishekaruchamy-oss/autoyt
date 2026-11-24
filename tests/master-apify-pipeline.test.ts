/**
 * tests/master-apify-pipeline.test.ts
 *
 * Master Verification Test Suite for AutoShorts Apify Integration:
 * 1. Multi-Account AES-256-GCM Credential Management & Token Masking
 * 2. Instagram Source Registration & Username Sanitization
 * 3. NEW_REEL_MONITOR Ingestion, SSRF Validation, and Idempotent Webhook Processing
 * 4. HISTORICAL_BACKFILL with Persistent D1 Cursor, Pagination, and Budget Caps
 * 5. 36h Meta CDN URL Expiry Recovery & Zero-Local-SSD Cloud Archiving into Google Drive
 * 6. Old Videos Manager Strategy Selection (OLDEST_FIRST / NEWEST_FIRST / MIXED)
 * 7. Shared Publishing Queue Handoff to Existing Gemini AI & YouTube Shorts Pipeline
 */

import { execSync } from 'node:child_process';

const TEST_FILES = [
  'tests/apify-multi-account-manager.test.ts',
  'tests/new-reel-monitor.test.ts',
  'tests/historical-backfill.test.ts',
  'tests/cdn-expiry-and-zero-ssd-streaming.test.ts',
  'tests/old-videos-manager-and-shared-queue.test.ts',
  'tests/apify-media-acquisition-audit.test.ts',
];

console.log('\n================================================================');
console.log('🚀 AUTOSHORTS: MASTER APIFY INTEGRATION VERIFICATION SUITE');
console.log('================================================================\n');

let allPassed = true;

for (const testFile of TEST_FILES) {
  console.log(`▶ Running ${testFile}...`);
  try {
    const output = execSync(`npx tsx ${testFile}`, { encoding: 'utf8', stdio: 'pipe' });
    console.log(`  ✓ PASSED: ${testFile}`);
  } catch (err: any) {
    console.error(`  ❌ FAILED: ${testFile}`);
    console.error(err.stdout || err.message);
    allPassed = false;
    break;
  }
}

if (!allPassed) {
  console.error('\n❌ MASTER VERIFICATION SUITE FAILED.\n');
  process.exit(1);
} else {
  console.log('\n================================================================');
  console.log('🎉 ALL 6 APIFY MASTER INTEGRATION SUITES PASSED (100% SUCCESS)');
  console.log('================================================================\n');
}
