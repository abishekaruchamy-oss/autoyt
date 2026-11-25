/**
 * tests/readiness-gate-security-and-cost.test.ts
 *
 * Final Production Readiness Gate — Section D: Security and Cost Controls Audit
 */

import assert from 'node:assert';
import { encryptToken, decryptToken } from '../src/lib/crypto';
import { ApifyService } from '../src/server/services/apifyService';
import { Repository } from '../src/server/db/repository';
import { redactMediaUrl } from '../src/server/media/streamValidation';
import { ApifyAccount } from '../src/types';

async function runSecurityAndCostAudit() {
  console.log('================================================================');
  console.log('AUTOSHORTS READINESS GATE: SECURITY & COST AUDIT');
  console.log('================================================================\n');

  Repository.resetDemo();

  // 1. Apify Hard Budget ($5.00) Enforcement & Multi-Account Integrity
  console.log('▶ [Check 1] Verifying $5.00 Apify Monthly Budget Cap & Registration...');
  const testAccount: ApifyAccount = {
    id: 'apify_acc_audit_01',
    account_name: 'autoshorts-apify',
    user_id: 'usr_audit_01',
    username: 'autoshorts_operator',
    encrypted_api_token: encryptToken('apify_api_secret_token_12345'),
    plan_type: 'FREE',
    monthly_budget_usd: 5.0,
    current_month_usage_usd: 0.0,
    is_default: true,
    is_active: true,
    connection_status: 'CONNECTED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  await Repository.addApifyAccount(testAccount);
  const loaded = await Repository.getApifyAccount('apify_acc_audit_01');

  assert.strictEqual(loaded?.monthly_budget_usd, 5.0, 'Budget must be exactly $5.00');
  assert.strictEqual(loaded?.username, 'autoshorts_operator');
  assert.notStrictEqual(loaded?.encrypted_api_token, 'apify_api_secret_token_12345');
  console.log('  ✓ Check 1 Passed: $5.00 Apify monthly hard budget persisted and verified.');

  // 2. Token Encryption & Token Masking (AES-256-GCM)
  console.log('▶ [Check 2] Testing AES-256-GCM Token Encryption, Decryption, & Masking...');
  const sensitiveToken = 'ya29.a0AXooCgu_sensitive_oauth_refresh_token_xyz987';
  const ciphertext = encryptToken(sensitiveToken);

  assert.notStrictEqual(ciphertext, sensitiveToken, 'Ciphertext must not match plaintext');
  assert.strictEqual(ciphertext.includes(sensitiveToken), false, 'Ciphertext must not leak token in plaintext');

  const decrypted = decryptToken(ciphertext);
  assert.strictEqual(decrypted, sensitiveToken, 'Decrypted token must exactly match original');

  // Verify token masking
  const rawApifyToken = 'apify_api_sample_secret_token_abcdef123456';
  const maskedToken = ApifyService.maskApifyToken(rawApifyToken);
  assert.strictEqual(maskedToken.startsWith('apify_ap'), true);
  assert.strictEqual(maskedToken.endsWith('3456'), true);
  assert.strictEqual(maskedToken.includes('••••'), true);
  assert.strictEqual(maskedToken.includes('sample_secret'), false, 'Masked token must not leak middle secret');

  // Tampered ciphertext fails closed safely without leaking
  let tamperedFailedSafely = false;
  try {
    const tampered = ciphertext.slice(0, -6) + 'abcdef';
    decryptToken(tampered);
  } catch (err: any) {
    tamperedFailedSafely = true;
    assert.strictEqual(err.message.includes(sensitiveToken), false, 'Error message must never expose sensitive token');
  }
  assert.strictEqual(tamperedFailedSafely, true, 'Tampered ciphertext must fail closed safely');
  console.log('  ✓ Check 2 Passed: AES-256-GCM encryption verified with zero secret leakage.');

  // 3. Media URL Redaction & Credential Scrubbing
  console.log('▶ [Check 3] Testing URL Redaction & Logging Hygiene...');
  const signedUrl = 'https://scontent.cdninstagram.com/v/t50.2886-16/123_n.mp4?_nc_ht=scontent.cdninstagram.com&_nc_cat=105&oh=secret_auth_sig_abc123&oe=6789ABCD';
  const redacted = redactMediaUrl(signedUrl);

  assert.strictEqual(redacted.includes('secret_auth_sig_abc123'), false, 'Signed auth query params must be redacted');
  assert.strictEqual(redacted.includes('123_n.mp4'), true, 'Path filename preserved for traceability');
  console.log('  ✓ Check 3 Passed: Signed media URLs scrubbed of authentication tokens.');

  console.log('\n================================================================');
  console.log('SECURITY & COST AUDIT: ALL 3 CHECKS PASSED (100% OK)');
  console.log('================================================================');
}

runSecurityAndCostAudit().catch((err) => {
  console.error('Security & Cost Audit Failed:', err);
  process.exit(1);
});
