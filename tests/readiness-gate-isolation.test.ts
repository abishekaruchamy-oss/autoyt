/**
 * tests/readiness-gate-isolation.test.ts
 *
 * Final Production Readiness Gate — Section C: Environment Isolation Audit
 */

import assert from 'node:assert';
import fs from 'node:fs';

async function runIsolationAudit() {
  console.log('================================================================');
  console.log('AUTOSHORTS READINESS GATE: ENVIRONMENT ISOLATION AUDIT');
  console.log('================================================================\n');

  // 1. Inspect wrangler.jsonc
  const wranglerRaw = fs.readFileSync('wrangler.jsonc', 'utf8');
  // Strip json comments outside string literals (preserving https:// URLs)
  const cleanJson = wranglerRaw.replace(/("(?:\\.|[^"\\])*")|\/\/.*$|\/\*[\s\S]*?\*\//gm, (_m, str) => str || '');
  const config = JSON.parse(cleanJson);

  console.log('▶ [Check 1] Inspecting Worker & Database Configuration...');
  assert.strictEqual(config.name, 'autoshorts', 'Top-level worker must be autoshorts');
  assert.strictEqual(config.env.staging.name, 'autoshorts-staging', 'Staging worker must be autoshorts-staging');

  const prodDb = config.d1_databases[0];
  const stageDb = config.env.staging.d1_databases[0];

  assert.strictEqual(prodDb.database_name, 'autoshorts-db', 'Prod DB name mismatch');
  assert.strictEqual(prodDb.database_id, '9a677418-27cc-46dd-bb6a-e988f8170975', 'Prod DB ID mismatch');

  assert.strictEqual(stageDb.database_name, 'autoshorts-db-staging', 'Staging DB name mismatch');
  assert.strictEqual(stageDb.database_id, '49940420-1ca0-4f77-a4c1-f45fbf952ec6', 'Staging DB ID mismatch');

  assert.notStrictEqual(prodDb.database_id, stageDb.database_id, 'Production and Staging D1 databases MUST be completely distinct');
  console.log('  ✓ Check 1 Passed: Separate worker names and isolated D1 database IDs confirmed.');

  // 2. Inspect Environment Variables & Safety Flags
  console.log('▶ [Check 2] Inspecting Environment Variables & Passive Staging Flags...');
  const stageVars = config.env.staging.vars;
  const prodVars = config.vars;

  assert.strictEqual(stageVars.ENVIRONMENT, 'staging', 'Staging ENVIRONMENT must be staging');
  assert.strictEqual(prodVars.ENVIRONMENT, 'production', 'Production ENVIRONMENT must be production');

  assert.strictEqual(stageVars.PASSIVE_STAGING_MODE, 'true', 'Staging MUST have PASSIVE_STAGING_MODE=true');
  assert.strictEqual(stageVars.DISABLE_SCHEDULED_POLLING, 'true', 'Staging MUST disable scheduled polling');
  assert.strictEqual(stageVars.DISABLE_AUTOMATIC_BACKFILL, 'true', 'Staging MUST disable automatic backfill');
  assert.strictEqual(stageVars.DISABLE_AUTOMATIC_UPLOADS, 'true', 'Staging MUST disable automatic uploads');
  assert.strictEqual(stageVars.POLLING_INTERVAL_MINUTES, '0', 'Staging polling interval must be 0 (disabled)');

  assert.strictEqual(stageVars.STORAGE_DEFAULT_FOLDER, 'Instagram Reels Backup Staging', 'Staging must use distinct Drive backup folder');
  assert.strictEqual(prodVars.STORAGE_DEFAULT_FOLDER, 'Instagram Reels Backup', 'Production uses production folder');
  console.log('  ✓ Check 2 Passed: Passive staging flags prevent unprompted background execution and cross-contamination.');

  // 3. Inspect Crons
  console.log('▶ [Check 3] Inspecting Cron Triggers...');
  assert.deepStrictEqual(
    config.triggers.crons,
    ['*/30 * * * *'],
    'Production crons verified (single non-overlapping */30 trigger)'
  );
  assert.deepStrictEqual(
    config.env.staging.triggers.crons,
    ['*/30 * * * *'],
    'Staging crons verified (single non-overlapping */30 trigger)'
  );
  console.log('  ✓ Check 3 Passed: Cron definitions verified.');

  console.log('\n================================================================');
  console.log('ENVIRONMENT ISOLATION AUDIT: ALL 3 CHECKS PASSED (100% OK)');
  console.log('================================================================');
}

runIsolationAudit().catch((err) => {
  console.error('Isolation Audit Failed:', err);
  process.exit(1);
});
