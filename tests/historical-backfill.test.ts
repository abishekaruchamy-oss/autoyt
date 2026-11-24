/**
 * tests/historical-backfill.test.ts
 *
 * Verifies Phase 5: HISTORICAL_BACKFILL Workflow, Persistent Cursor,
 * Deduplication against Master Database, Budget Caps, and Pause/Resume.
 */

import assert from 'node:assert';
import { Repository } from '../src/server/db/repository';
import { InstagramSourceService } from '../src/server/services/instagramSourceService';
import { HistoricalBackfillService } from '../src/server/services/historicalBackfillService';
import { encryptToken } from '../src/lib/crypto';
import { ApifyAccount } from '../src/types';

async function runHistoricalBackfillTests() {
  console.log('\n================================================================');
  console.log('🧪 AUTOSHORTS: HISTORICAL BACKFILL & CURSOR TESTS');
  console.log('================================================================\n');

  Repository.resetDemo();

  // 1. Setup Apify Account and Instagram Source
  console.log('[Test 1] Setting up Apify Account & Instagram Source:');
  const account: ApifyAccount = {
    id: 'apify_acc_hist',
    account_name: 'Backfill Apify Account',
    encrypted_api_token: encryptToken('apify_api_token_hist_test'),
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
    monitoringFrequencyHours: 6,
    maxBatchSize: 100,
  });
  console.log(`  ✓ Source @${source.username} initialized.`);

  // 2. Cursor Creation & Initial State
  console.log('\n[Test 2] Persistent Backfill Cursor Initialization:');
  const initialCursor = await HistoricalBackfillService.getOrCreateCursor(source.id);
  assert.strictEqual(initialCursor.status, 'IDLE');
  assert.strictEqual(initialCursor.total_discovered_count, 0);
  assert.strictEqual(initialCursor.accumulated_cost_usd, 0.0);
  assert.strictEqual(initialCursor.cursor_position, null);
  console.log('  ✓ Cursor initialized in D1 with status: IDLE, total: 0');

  // 3. Mock Apify Run & Execute Batch 1
  console.log('\n[Test 3] Executing Backfill Batch 1:');
  const mockBatchItems1 = [
    {
      id: 'media_101',
      shortcode: 'hist_code_001',
      url: 'https://www.instagram.com/reel/hist_code_001/',
      videoUrl: 'https://instagram.fkiv7-1.fna.fbcdn.net/sample1.mp4',
      caption: 'Historical Reel 1',
      timestamp: '2026-11-20T10:00:00.000Z',
      duration: 35.0,
    },
    {
      id: 'media_102',
      shortcode: 'hist_code_002',
      url: 'https://www.instagram.com/reel/hist_code_002/',
      videoUrl: 'https://instagram.fkiv7-1.fna.fbcdn.net/sample2.mp4',
      caption: 'Historical Reel 2',
      timestamp: '2026-11-19T10:00:00.000Z',
      duration: 45.0,
    },
  ];

  const mockFetchApify = async (url: string | URL | Request): Promise<Response> => {
    const urlStr = url.toString();
    if (urlStr.includes('/runs') && !urlStr.includes('/actor-runs')) {
      return new Response(
        JSON.stringify({
          data: {
            id: 'run_hist_001',
            actId: 'apify/instagram-scraper',
            status: 'SUCCEEDED',
            defaultDatasetId: 'dataset_hist_001',
          },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/actor-runs/')) {
      return new Response(
        JSON.stringify({
          data: {
            id: 'run_hist_001',
            status: 'SUCCEEDED',
            defaultDatasetId: 'dataset_hist_001',
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }
    if (urlStr.includes('/datasets/')) {
      return new Response(JSON.stringify(mockBatchItems1), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('Not found', { status: 404 });
  };

  const batch1Result = await HistoricalBackfillService.executeBackfillBatch(source.id, {
    batchSize: 50,
    fetchFn: mockFetchApify as any,
  });

  assert.strictEqual(batch1Result.success, true);
  assert.strictEqual(batch1Result.newlyDiscoveredCount, 2);
  assert.strictEqual(batch1Result.oldestTimestampReached, '2026-11-19T10:00:00.000Z');

  const cursorAfterBatch1 = await HistoricalBackfillService.getOrCreateCursor(source.id);
  assert.strictEqual(cursorAfterBatch1.total_discovered_count, 2);
  assert.strictEqual(cursorAfterBatch1.oldest_timestamp_reached, '2026-11-19T10:00:00.000Z');
  assert(cursorAfterBatch1.accumulated_cost_usd > 0, 'Cost should be accumulated');
  console.log(`  ✓ Batch 1 completed. Discovered: 2, Oldest timestamp: ${cursorAfterBatch1.oldest_timestamp_reached}`);
  console.log(`  ✓ Accumulated cost: $${cursorAfterBatch1.accumulated_cost_usd.toFixed(4)}`);

  // 4. Pause and Resume Controls
  console.log('\n[Test 4] Pause & Resume Backfill Controls:');
  await HistoricalBackfillService.pauseBackfill(source.id);
  const pausedCursor = await HistoricalBackfillService.getOrCreateCursor(source.id);
  assert.strictEqual(pausedCursor.status, 'PAUSED');

  // Attempting batch while paused should fail gracefully
  const pausedRun = await HistoricalBackfillService.executeBackfillBatch(source.id, {
    fetchFn: mockFetchApify as any,
  });
  assert.strictEqual(pausedRun.success, false);
  assert.strictEqual(pausedRun.status, 'PAUSED');
  console.log('  ✓ Execution blocked while PAUSED.');

  await HistoricalBackfillService.resumeBackfill(source.id);
  const resumedCursor = await HistoricalBackfillService.getOrCreateCursor(source.id);
  assert.strictEqual(resumedCursor.status, 'IDLE');
  console.log('  ✓ Backfill resumed successfully.');

  // 5. Budget Ceiling Protection
  console.log('\n[Test 5] Budget Ceiling Enforcement ($0.005 limit):');
  // Set tiny limit so it triggers stop
  const budgetRun = await HistoricalBackfillService.executeBackfillBatch(source.id, {
    maxCostLimitUsd: 0.005, // limit already exceeded by Batch 1
    fetchFn: mockFetchApify as any,
  });
  assert.strictEqual(budgetRun.success, false);
  assert.strictEqual(budgetRun.status, 'PAUSED');
  assert(budgetRun.error?.includes('Budget limit'), 'Should explain budget ceiling hit');
  console.log(`  ✓ Hard budget limit defended: ${budgetRun.error}`);

  // 6. Reset Backfill
  console.log('\n[Test 6] Reset Backfill Cursor:');
  await HistoricalBackfillService.resetBackfill(source.id);
  const resetCursor = await HistoricalBackfillService.getOrCreateCursor(source.id);
  assert.strictEqual(resetCursor.total_discovered_count, 0);
  assert.strictEqual(resetCursor.oldest_timestamp_reached, null);
  assert.strictEqual(resetCursor.status, 'IDLE');
  console.log('  ✓ Cursor reset to zero state.');

  console.log('\n================================================================');
  console.log('🎉 ALL HISTORICAL BACKFILL & CURSOR TESTS PASSED');
  console.log('================================================================\n');
}

runHistoricalBackfillTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
