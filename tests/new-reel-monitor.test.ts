/**
 * tests/new-reel-monitor.test.ts
 *
 * Verifies Phase 3 & 4: Instagram Profile Configuration,
 * NEW_REEL_MONITOR Ingestion, Webhook Idempotency, SSRF Protections, and Deduplication.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { Repository } from '../src/server/db/repository';
import { InstagramSourceService } from '../src/server/services/instagramSourceService';
import { NewReelMonitorService } from '../src/server/services/newReelMonitorService';
import { encryptToken } from '../src/lib/crypto';
import { ApifyAccount, InstagramSource } from '../src/types';

async function runNewReelMonitorTests() {
  console.log('\n================================================================');
  console.log('🧪 AUTOSHORTS: NEW REEL MONITOR & WEBHOOK TESTS');
  console.log('================================================================\n');

  Repository.resetDemo();

  // 1. Setup Apify Account
  console.log('[Test 1] Setting up default Apify Account:');
  const account: ApifyAccount = {
    id: 'apify_acc_test',
    account_name: 'Test Apify Account',
    encrypted_api_token: encryptToken('apify_api_token_test_abc123'),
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
  console.log('  ✓ Apify Account configured in database.');

  // 2. Create Instagram Source
  console.log('\n[Test 2] Configuring Instagram Source:');
  const source = await InstagramSourceService.createSource({
    profileUrlOrUsername: 'https://www.instagram.com/zackdfilms/?hl=en',
    monitoringFrequencyHours: 6,
    maxBatchSize: 50,
  });
  assert.strictEqual(source.username, 'zackdfilms');
  assert.strictEqual(source.profile_url, 'https://www.instagram.com/zackdfilms/');
  assert.strictEqual(source.assigned_apify_account_id, 'apify_acc_test');
  console.log(`  ✓ Source @${source.username} created with canonical URL: ${source.profile_url}`);

  // 3. SSRF Permitted Host Validation
  console.log('\n[Test 3] SSRF Meta CDN Domain Allowlist:');
  const validMetaCdn1 = 'https://instagram.fkiv7-1.fna.fbcdn.net/o1/v/t2/f2/m86/sample.mp4?oe=6B066882';
  const validMetaCdn2 = 'https://scontent-iad3-1.fbcdn.net/v/t15/sample.mp4';
  const invalidHost1 = 'https://evil-attacker.com/malicious.mp4';
  const invalidHost2 = 'http://169.254.169.254/latest/meta-data/';
  const invalidHost3 = 'https://localhost:8080/exploit.mp4';

  assert.strictEqual(NewReelMonitorService.isPermittedMetaCdnUrl(validMetaCdn1), true);
  assert.strictEqual(NewReelMonitorService.isPermittedMetaCdnUrl(validMetaCdn2), true);
  assert.strictEqual(NewReelMonitorService.isPermittedMetaCdnUrl(invalidHost1), false);
  assert.strictEqual(NewReelMonitorService.isPermittedMetaCdnUrl(invalidHost2), false);
  assert.strictEqual(NewReelMonitorService.isPermittedMetaCdnUrl(invalidHost3), false);
  console.log('  ✓ Official Meta CDN URLs approved; arbitrary hosts and loopbacks rejected.');

  // 4. Ingest Sample Dataset
  console.log('\n[Test 4] Dataset Processing & Ingestion into master_reels:');
  const samplePath = path.join(__dirname, 'fixtures', 'apify_dataset_sample.json');
  const rawData = fs.readFileSync(samplePath, 'utf8');
  const datasetItems = JSON.parse(rawData);

  const discoveryResult = await NewReelMonitorService.processDatasetItems(datasetItems, {
    source,
    apifyAccountId: account.id,
    runId: 'run_sample_123',
    datasetId: 'dataset_sample_456',
    workflow: 'NEW_REEL_MONITOR',
  });

  assert.strictEqual(discoveryResult.success, true);
  assert.strictEqual(discoveryResult.newlyDiscoveredCount, 10);
  assert.strictEqual(discoveryResult.alreadyExistedCount, 0);

  const storedReels = await Repository.listMasterReels({ sourceId: source.id });
  assert.strictEqual(storedReels.length, 10);
  console.log(`  ✓ 10 Reels successfully ingested with status PENDING.`);

  // 5. Deduplication: Ingesting Same Dataset Again
  console.log('\n[Test 5] Deduplication Invariant:');
  const duplicateRun = await NewReelMonitorService.processDatasetItems(datasetItems, {
    source,
    apifyAccountId: account.id,
    runId: 'run_sample_duplicate',
    datasetId: 'dataset_sample_456',
    workflow: 'NEW_REEL_MONITOR',
  });

  assert.strictEqual(duplicateRun.newlyDiscoveredCount, 0, 'Must not insert duplicates');
  assert.strictEqual(duplicateRun.alreadyExistedCount, 10, 'Must identify all 10 as existing');

  const afterCount = await Repository.listMasterReels({ sourceId: source.id });
  assert.strictEqual(afterCount.length, 10, 'Total stored records must remain 10');
  console.log('  ✓ Deduplication verified: 0 duplicate records created on second pass.');

  // 6. Webhook Idempotency Check
  console.log('\n[Test 6] Webhook Idempotency:');
  const mockWebhookPayload = {
    eventType: 'ACTOR.RUN.SUCCEEDED',
    eventData: {
      actorId: 'apify/instagram-scraper',
      actorRunId: 'run_webhook_test_001',
      defaultDatasetId: 'dataset_sample_456',
    },
  };

  const mockFetchDataset = async (url: string | URL | Request): Promise<Response> => {
    return new Response(JSON.stringify(datasetItems), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  const webhook1 = await NewReelMonitorService.handleWebhookPayload(mockWebhookPayload, {
    sourceId: source.id,
    accountId: account.id,
    fetchFn: mockFetchDataset as any,
  });
  assert.strictEqual(webhook1.success, true);

  // Deliver identical webhook second time
  const webhook2 = await NewReelMonitorService.handleWebhookPayload(mockWebhookPayload, {
    sourceId: source.id,
    accountId: account.id,
    fetchFn: mockFetchDataset as any,
  });
  assert.strictEqual(webhook2.success, true);
  assert(webhook2.message.includes('idempotent skip'), 'Second webhook must be skipped idempotently');
  console.log('  ✓ Webhook handler verified: duplicate delivery handled idempotently.');

  console.log('\n================================================================');
  console.log('🎉 ALL NEW REEL MONITOR & WEBHOOK TESTS PASSED');
  console.log('================================================================\n');
}

runNewReelMonitorTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
