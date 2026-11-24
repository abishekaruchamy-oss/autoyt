/**
 * tests/apify-multi-account-manager.test.ts
 *
 * Verifies Phase 2: Apify Multi-Account Integration, AES-256-GCM Security,
 * Token Masking, Multi-Account Independence, and Usage Tracking.
 */

import assert from 'node:assert';
import { Repository } from '../src/server/db/repository';
import { ApifyService } from '../src/server/services/apifyService';
import { encryptToken, decryptToken } from '../src/lib/crypto';
import { ApifyAccount } from '../src/types';

async function runApifyMultiAccountTests() {
  console.log('\n================================================================');
  console.log('🧪 AUTOSHORTS: APIFY MULTI-ACCOUNT INTEGRATION TESTS');
  console.log('================================================================\n');

  Repository.resetDemo();

  // 1. Mock Apify API validation
  console.log('[Test 1] Validating Apify Token Service:');
  const mockFetchValid = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    return new Response(
      JSON.stringify({
        data: {
          id: 'usr_apify_demo_1',
          username: 'autoshorts_prod',
          email: 'admin@autoshorts.io',
          plan: { type: 'FREE' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const validationResult = await ApifyService.validateToken('apify_api_valid_token_xyz12345', mockFetchValid as any);
  assert.strictEqual(validationResult.valid, true);
  assert.strictEqual(validationResult.user?.username, 'autoshorts_prod');
  assert.strictEqual(validationResult.user?.plan, 'FREE');
  console.log('  ✓ Token validated successfully. User: @autoshorts_prod');

  // 2. Encryption and Token Masking Test
  console.log('\n[Test 2] AES-256-GCM Encryption & Token Masking:');
  const rawToken = 'apify_api_secret_token_1234567890abcdef';
  const encrypted = encryptToken(rawToken);
  assert.notStrictEqual(encrypted, rawToken);
  assert(encrypted.includes(':'), 'Encrypted token should follow iv:tag:ciphertext format');

  const decrypted = decryptToken(encrypted);
  assert.strictEqual(decrypted, rawToken);

  const masked = ApifyService.maskApifyToken(rawToken);
  assert.strictEqual(masked.startsWith('apify_ap'), true);
  assert.strictEqual(masked.endsWith('cdef'), true);
  assert(masked.includes('••••'), 'Masked token should obscure middle characters');
  console.log(`  ✓ Raw token correctly encrypted and decrypted.`);
  console.log(`  ✓ Masked preview: ${masked}`);

  // 3. Multi-Account Registration in Repository
  console.log('\n[Test 3] Multi-Account Independence:');
  const account1: ApifyAccount = {
    id: 'apify_acc_1',
    account_name: 'Primary Apify Account',
    user_id: 'usr_1',
    username: 'autoshorts_primary',
    encrypted_api_token: encryptToken('apify_api_primary_token_111111'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 0.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  const account2: ApifyAccount = {
    id: 'apify_acc_2',
    account_name: 'Secondary Fallback Account',
    user_id: 'usr_2',
    username: 'autoshorts_secondary',
    encrypted_api_token: encryptToken('apify_api_secondary_token_222222'),
    plan_type: 'PAY_PER_EVENT',
    monthly_budget_usd: 10.0,
    current_month_usage_usd: 0.0,
    is_default: false,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await Repository.addApifyAccount(account1);
  await Repository.addApifyAccount(account2);

  const accounts = await Repository.listApifyAccounts();
  assert.strictEqual(accounts.length, 2);
  console.log(`  ✓ 2 independent Apify accounts registered.`);

  const defaultAcc = await Repository.getDefaultApifyAccount();
  assert.strictEqual(defaultAcc?.id, 'apify_acc_1');
  assert.strictEqual(defaultAcc?.is_default, true);
  console.log(`  ✓ Default account verified: ${defaultAcc?.account_name}`);

  // 4. Default Switching
  console.log('\n[Test 4] Switching Default Account:');
  await Repository.setDefaultApifyAccount('apify_acc_2');
  const newDefault = await Repository.getDefaultApifyAccount();
  assert.strictEqual(newDefault?.id, 'apify_acc_2');
  const oldAccount = await Repository.getApifyAccount('apify_acc_1');
  assert.strictEqual(oldAccount?.is_default, false, 'Previous default must be reset to false');
  console.log(`  ✓ Default smoothly switched to Account 2.`);

  // 5. Usage & Budget Tracking
  console.log('\n[Test 5] Usage & Budget Tracking:');
  await Repository.recordApifyUsage({
    id: 'usage_1',
    apify_account_id: 'apify_acc_2',
    run_id: 'run_test_999',
    actor_id: 'apify/instagram-scraper',
    workflow_type: 'NEW_REEL_MONITOR',
    charge_usd: 0.025,
    dataset_items_count: 10,
    duration_seconds: 14.5,
    recorded_at: new Date().toISOString(),
  });

  const usage = await Repository.getApifyAccountUsage('apify_acc_2');
  assert.strictEqual(usage.recordsCount, 1);
  assert.strictEqual(usage.totalUsd, 0.025);

  const acc2Updated = await Repository.getApifyAccount('apify_acc_2');
  assert.strictEqual(acc2Updated?.current_month_usage_usd, 0.025);
  console.log(`  ✓ Usage tracked atomically. Current usage: $${acc2Updated?.current_month_usage_usd}`);

  // 6. Account Deletion / Disconnection
  console.log('\n[Test 6] Account Disconnection:');
  await Repository.deleteApifyAccount('apify_acc_1');
  const remaining = await Repository.listApifyAccounts();
  assert.strictEqual(remaining.length, 1);
  assert.strictEqual(remaining[0].id, 'apify_acc_2');
  console.log(`  ✓ Account 1 disconnected cleanly without affecting Account 2.`);

  // 7. Regression: Real-World Apify /v2/users/me Plan Object & D1 Type Safety
  console.log('\n[Test 7] Regression: Real Apify /v2/users/me Plan Object Schema & D1 Binding Safety:');
  const mockFetchRealApifyMe = async (): Promise<Response> => {
    return new Response(
      JSON.stringify({
        data: {
          id: 'w64b7389a12bc90fe',
          username: 'abishek_autoshorts',
          email: 'operator@example.com',
          plan: {
            id: 'Free',
            description: 'Free plan tier with $5 monthly credits',
            isEnabled: true,
            monthlyBasePriceUsd: 0,
            monthlyUsageCreditsUsd: 5,
            maxMonthlyUsageUsd: 5,
            maxActorMemoryGbytes: 32,
          },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  };

  const realValidation = await ApifyService.validateToken('apify_api_real_token_123', mockFetchRealApifyMe as any);
  assert.strictEqual(realValidation.valid, true);
  assert.strictEqual(typeof realValidation.user?.plan, 'string', 'Plan must be a sanitized string, not an object');
  assert.strictEqual(realValidation.user?.plan, 'Free');
  console.log(`  ✓ Real Apify plan object successfully resolved to string: "${realValidation.user?.plan}"`);

  // Verify simulated Cloudflare D1 strict type check (.bind rejects typeof object)
  const simulatedD1Bind = (...args: any[]) => {
    for (const [idx, arg] of args.entries()) {
      if (typeof arg === 'object' && arg !== null) {
        throw new Error(`D1_TYPE_ERROR: Type 'object' not supported for value '${arg}' at parameter index ${idx}`);
      }
    }
    return { success: true };
  };

  // Reproduce the original failure condition:
  const rawPlanObject = { id: 'Free', isEnabled: true };
  assert.throws(
    () => simulatedD1Bind('id_1', 'Account', rawPlanObject),
    /D1_TYPE_ERROR: Type 'object' not supported/,
    'Original code must throw D1_TYPE_ERROR when plain object is passed'
  );
  console.log('  ✓ Original D1_TYPE_ERROR successfully reproduced with raw object binding.');

  // Verify that sanitized values pass simulated D1 bind without error:
  const { sanitizeD1Value } = await import('../src/server/db/repository');
  const sanitizedPlan = sanitizeD1Value(rawPlanObject, 'plan_type');
  assert.strictEqual(typeof sanitizedPlan, 'string');
  assert.strictEqual(sanitizedPlan, 'Free');
  assert.doesNotThrow(() => {
    simulatedD1Bind(
      sanitizeD1Value('id_1'),
      sanitizeD1Value('Account'),
      sanitizeD1Value(rawPlanObject, 'plan_type'),
      sanitizeD1Value(true),
      sanitizeD1Value(5.0),
      sanitizeD1Value(null)
    );
  });
  console.log('  ✓ Sanitized values passed strict D1 binding simulation without error.');

  // Test adding account with real-world validation output
  const regressionAccount: ApifyAccount = {
    id: 'apify_acc_regression',
    account_name: 'autoshorts-apify',
    user_id: realValidation.user!.id,
    username: realValidation.user!.username,
    encrypted_api_token: encryptToken('apify_api_regression_token'),
    plan_type: realValidation.user!.plan || 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 0.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await Repository.addApifyAccount(regressionAccount);
  const fetched = await Repository.getApifyAccount('apify_acc_regression');
  assert.strictEqual(fetched?.plan_type, 'Free');
  assert.strictEqual(fetched?.monthly_budget_usd, 5.0);
  assert.strictEqual(decryptToken(fetched!.encrypted_api_token), 'apify_api_regression_token');
  console.log('  ✓ Regression account registered and read back successfully with string plan_type and AES-256-GCM decrypted token.');

  console.log('\n================================================================');
  console.log('🎉 ALL APIFY MULTI-ACCOUNT TESTS PASSED');
  console.log('================================================================\n');
}

runApifyMultiAccountTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
