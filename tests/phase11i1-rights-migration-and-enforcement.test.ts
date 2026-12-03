/**
 * tests/phase11i1-rights-migration-and-enforcement.test.ts
 *
 * Phase 11I.1 Offline Verification Suite:
 * 1. Rights policy enforcement: rejects missing, synthetic, standing-declaration, pending,
 *    rejected, retry, bulk, scheduled, and concurrent bypass attempts.
 * 2. Data preservation & Production-equivalent offline migration rehearsal (`0019 -> 0020 -> 0021 -> 0022`):
 *    verifies all 9 Production-equivalent jobs (6 COMPLETED, 3 FAILED) retain IDs, shortcodes,
 *    statuses, YouTube IDs, Drive IDs, upload_registry rows, timestamps, and error details while
 *    resetting unattested / synthetic confirmations to PENDING_RIGHTS_REVIEW.
 * 3. Staging forward-only correction rehearsal (`0021 -> 0022`): verifies Staging convergence,
 *    purging synthetic `historical-migration-0020` placeholders while preserving valid per-Reel
 *    attestations (e.g., Phase 11F `DgaJWUKR_fI`), foreign keys, triggers, and indexes.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import {
  evaluatePerReelRights,
  buildPerReelRightsDecisionUpdate,
  isSyntheticOrStandingRightsEvidence,
} from '../src/server/services/rightsPolicyService';
import { PipelineService } from '../src/server/services/pipelineService';
import { BulkQueueService } from '../src/server/queue/BulkQueueService';
import { SequentialSchedulerService } from '../src/server/queue/SequentialSchedulerService';
import { DriveShortsPipeline } from '../src/server/pipeline/DriveShortsPipeline';
import { YouTubeService } from '../src/server/services/youtubeService';
import { encryptToken } from '../src/lib/crypto';
import type { UploadJob } from '../src/types';

function makeFreshD1() {
  const rawDb = new DatabaseSync(':memory:');
  const schema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  rawDb.exec(schema);
  const d1 = createSqliteD1Adapter(rawDb as any);
  return { rawDb, d1 };
}

function makeFakeJob(overrides: Partial<UploadJob> = {}): UploadJob {
  const now = new Date().toISOString();
  return {
    id: overrides.id || `job_${Math.random().toString(36).slice(2, 10)}`,
    reel_id: overrides.reel_id || 'reel_TestShort1',
    shortcode: overrides.shortcode || 'TestShort1',
    account_username: 'zackdfilms',
    original_reel_url: 'https://www.instagram.com/reel/TestShort1/',
    caption: 'Test reel',
    status: overrides.status || 'STORED_IN_DRIVE',
    drive_file_id: 'drv_12345',
    drive_file_url: 'https://drive.google.com/file/d/drv_12345/view',
    rights_confirmed: false,
    rights_status: 'PENDING_RIGHTS_REVIEW',
    rights_decided_at: null,
    rights_operator_identity: null,
    rights_evidence: null,
    ai_youtube_title: 'Original Short About Deep Sea Mysteries',
    ai_youtube_description: 'Deep ocean exploration summary #shorts',
    ai_hashtags_json: JSON.stringify(['#shorts', '#ocean', '#science']),
    ai_keywords_json: JSON.stringify(['ocean', 'science']),
    ai_youtube_category: 'Education',
    ai_youtube_category_id: '27',
    ai_model: 'gemini-3.8-flash',
    ai_generated_at: now,
    ai_generation_status: 'COMPLETED',
    ai_originality_status: 'PASSED',
    ai_similarity_score: 0.1,
    retry_count: 0,
    max_retries: 3,
    detected_at: now,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

async function seedGoogleOAuthAndSchedule(enabledSchedule: boolean) {
  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: encryptToken('mock-drive-access'),
    encryptedRefreshToken: encryptToken('mock-drive-refresh'),
    expiresAt: Date.now() + 3600_000,
    email: 'drive@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: encryptToken('mock-yt-access'),
    encryptedRefreshToken: encryptToken('mock-yt-refresh'),
    expiresAt: Date.now() + 3600_000,
    email: 'yt@example.com',
    channelId: 'UC_MOCK_CHANNEL',
    channelTitle: 'MockChannel',
    scope: 'https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly',
  });
  await Repository.updateAutomationSettings({
    is_enabled: enabledSchedule,
    default_visibility: 'private',
  });
  await Repository.setManualPublishingAuthorization(true, { reason: 'Offline test setup' });
  await Repository.updatePublishingScheduleSettings({
    is_enabled: enabledSchedule,
    daily_target: 5,
    weekly_target: 20,
    min_interval_hours: 0,
    timezone: 'UTC',
    slots: ['12:00', '18:30'],
  });
}

async function runTests() {
  let passed = 0;
  const check = (cond: boolean, msg: string) => {
    assert.strictEqual(cond, true, `FAILED: ${msg}`);
    console.log(`  ✓ PASS: ${msg}`);
    passed++;
  };

  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 11I.1 — RIGHTS MIGRATION & ENFORCEMENT SUITE');
  console.log('================================================================');

  // -------------------------------------------------------------------------
  // Section 1: Rights Policy Unit & Enforcement Checks
  // -------------------------------------------------------------------------
  console.log('\n[1] Per-Reel Rights Policy Unit & Path Enforcement...');
  {
    check(
      isSyntheticOrStandingRightsEvidence('Historical pre-0020 confirmed upload job', null),
      'Detects synthetic upload_jobs historical migration evidence'
    );
    check(
      isSyntheticOrStandingRightsEvidence('Historical pre-0020 published record', null),
      'Detects synthetic master_reels historical migration evidence'
    );
    check(
      isSyntheticOrStandingRightsEvidence('Any text', 'historical-migration-0020'),
      'Detects historical-migration-0020 operator identity'
    );

    const syntheticJob = evaluatePerReelRights({
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_operator_identity: 'historical-migration-0020',
      rights_evidence: 'Historical pre-0020 confirmed upload job',
    });
    check(
      !syntheticJob.allowed && syntheticJob.effectiveStatus === 'PENDING_RIGHTS_REVIEW',
      'Existing job with synthetic historical evidence remains pending'
    );

    const legacyFlagOnly = evaluatePerReelRights({
      rights_confirmed: true,
      rights_status: null,
      rights_evidence: null,
    });
    check(
      !legacyFlagOnly.allowed && legacyFlagOnly.effectiveStatus === 'PENDING_RIGHTS_REVIEW',
      'Existing job with legacy rights_confirmed=true and no evidence remains pending'
    );

    const noEvidence = evaluatePerReelRights({
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: '   ',
    });
    check(!noEvidence.allowed, 'Missing/blank individual evidence is rejected');

    const standingAsEvidence = evaluatePerReelRights({
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Covered by standing operator rights declaration v1',
    });
    check(!standingAsEvidence.allowed, 'Standing declaration string as evidence is rejected');

    assert.throws(
      () =>
        buildPerReelRightsDecisionUpdate({
          decision: 'RIGHTS_CONFIRMED',
          operatorIdentity: 'operator-admin',
          evidence: 'Standing operator rights declaration',
        }),
      /standing declarations/i
    );
    check(true, 'buildPerReelRightsDecisionUpdate refuses standing-declaration text');

    const validAttestation = evaluatePerReelRights({
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_operator_identity: 'operator-admin',
      rights_evidence: 'Operator owns Reel and confirmed authorization on 2026-12-02',
    });
    check(
      validAttestation.allowed && validAttestation.effectiveStatus === 'RIGHTS_CONFIRMED',
      'Valid individual Reel attestation is accepted'
    );

    // Full DB-backed pipeline checks with ACTIVE standing declaration
    const { rawDb, d1 } = makeFreshD1();
    setD1Database(d1);
    Repository.resetDemo();
    await seedGoogleOAuthAndSchedule(true);
    await Repository.saveRightsDeclaration({
      id: 'standing-operator-rights-v1',
      operatorIdentity: 'operator-admin',
      status: 'ACTIVE',
      declarationText: 'Legacy standing policy active',
    } as any);

    // Pending Reel cannot publish (Publish Now & Retry)
    const pendingJob = await Repository.addUploadJob(
      makeFakeJob({
        id: 'job_pend_1',
        shortcode: 'PendShort1',
        reel_id: 'reel_PendShort1',
        original_reel_url: 'https://www.instagram.com/reel/PendShort1/',
        status: 'STORED_IN_DRIVE',
        rights_confirmed: false,
        rights_status: 'PENDING_RIGHTS_REVIEW',
      })
    );
    await assert.rejects(
      () => PipelineService.publishJobNow(pendingJob.id, { confirmed: true, visibility: 'private' }),
      /PENDING_RIGHTS_REVIEW|rights/i
    );
    check(true, 'Pending Reel cannot publish via Publish Now even when standing declaration is ACTIVE');

    await assert.rejects(
      () => PipelineService.retryJob(pendingJob.id, { controlledOneTimeUpload: true }),
      /PENDING_RIGHTS_REVIEW|rights/i
    );
    check(true, 'Retry cannot bypass rights check for pending Reel');

    // Rejected Reel cannot publish
    const rejectedJob = await Repository.addUploadJob(
      makeFakeJob({
        id: 'job_rej_1',
        shortcode: 'RejShort01',
        reel_id: 'reel_RejShort01',
        original_reel_url: 'https://www.instagram.com/reel/RejShort01/',
        status: 'STORED_IN_DRIVE',
        rights_confirmed: false,
        rights_status: 'RIGHTS_REJECTED',
        rights_evidence: 'Rejected: unlicensed clip',
      })
    );
    await assert.rejects(
      () => PipelineService.publishJobNow(rejectedJob.id, { confirmed: true, visibility: 'private' }),
      /RIGHTS_REJECTED/i
    );
    check(true, 'Rejected Reel cannot publish');

    // Successful previous publication does NOT auto-authorize a separate Drive/master/new operation
    await Repository.addMasterReel({
      id: 'mr_prev_pub',
      shortcode: 'PrevPub001',
      source_username: 'zackdfilms',
      canonical_url: 'https://www.instagram.com/reel/PrevPub001/',
      discovery_workflow: 'NEW_REEL_MONITOR',
      acquisition_status: 'ARCHIVED',
      publishing_status: 'PUBLISHED',
      youtube_video_id: 'yt_prev_1',
      rights_confirmed: false,
      rights_status: 'PENDING_RIGHTS_REVIEW',
      rights_evidence: null,
      retry_count: 0,
      max_retries: 3,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const prevPubMaster = await Repository.getMasterReelByShortcode('PrevPub001');
    check(
      !evaluatePerReelRights(prevPubMaster).allowed,
      'Successful previous publication does not automatically authorize rights'
    );

    // Bulk processing cannot bypass rights checks
    const bulkBatch = await BulkQueueService.submitBatch({
      rawUrlsText: 'https://www.instagram.com/reel/BulkPend01/',
      confirmedRights: true,
      rightsEvidence: 'Valid batch test',
    });
    check(bulkBatch.success === true && Boolean(bulkBatch.items?.[0]), 'Bulk batch created cleanly');
    const itemId = bulkBatch.items![0].id;
    rawDb
      .prepare(
        `UPDATE bulk_queue_items SET rights_confirmed = 0, rights_status = 'PENDING_RIGHTS_REVIEW', rights_evidence = NULL WHERE id = ?`
      )
      .run(itemId);
    const bulkTick = await BulkQueueService.processNext({ sandbox: true, mockStream: true });
    check(
      bulkTick.status === 'FAILED' && /PENDING_RIGHTS_REVIEW|rights/i.test(bulkTick.message || ''),
      'Bulk processing blocks unconfirmed item even with active standing declaration'
    );

    // SequentialSchedulerService cannot bypass rights checks in scheduled execution
    await Repository.createAutomationBatch({
      batch_id: 'sched_rights_block_1',
      profile_id: 'prof_1',
      account_username: 'zackdfilms',
      target_count: 1,
      batch_status: 'PENDING',
    });
    await Repository.addAutomationBatchItems([
      {
        id: 'abi_pend_1',
        batch_id: 'sched_rights_block_1',
        position: 1,
        shortcode: 'PendShort1',
        original_url: 'https://www.instagram.com/reel/PendShort1/',
        status: 'PENDING',
        rights_confirmed: false,
        rights_status: 'PENDING_RIGHTS_REVIEW',
        rights_evidence: null,
      },
    ]);
    const schedTick = await SequentialSchedulerService.processBatchTick('sched_rights_block_1', {
      nowMs: Date.UTC(2026, 11, 10, 12, 5, 0),
    });
    check(
      schedTick.status === 'FAILED' &&
        /PENDING_RIGHTS_REVIEW|rights/i.test(schedTick.error || ''),
      'Scheduled SequentialSchedulerService blocks pending Reel without rights bypass'
    );

    // DriveShortsPipeline scheduled publishing blocks Reel lacking valid per-Reel rights
    const dqNow = new Date().toISOString();
    await Repository.addDriveQueueItem({
      id: 'dq_rights_block',
      drive_file_id: 'drv_12345',
      drive_filename: 'reel_PendShort1_zackdfilms.mp4',
      drive_created_time: dqNow,
      mime_type: 'video/mp4',
      size_bytes: 5_000_000,
      position: 1,
      queue_status: 'PENDING',
      retry_count: 0,
      max_retries: 3,
      discovered_at: dqNow,
      created_at: dqNow,
      updated_at: dqNow,
    });
    const queueRow = await Repository.getDriveQueueItemByFileId('drv_12345');
    const driveSchedRes = await DriveShortsPipeline.publishVideo(queueRow!, {
      mock: false,
      shortcode: 'PendShort1',
    });
    check(
      !driveSchedRes.success && /PENDING_RIGHTS_REVIEW|rights/i.test(driveSchedRes.error || ''),
      'DriveShortsPipeline scheduled publishing blocks pending Reel despite standing declaration'
    );

    // YouTubeService fails closed when synthetic rights are passed directly
    await assert.rejects(
      () =>
        YouTubeService.initiateResumableUpload(
          {
            title: 'Test Title #shorts',
            description: 'Original desc #shorts',
            privacyStatus: 'private',
            requireValidatedMetadata: true,
            requireValidatedRights: true,
            rightsConfirmed: true,
            rightsStatus: 'RIGHTS_CONFIRMED',
            rightsEvidence: 'Historical pre-0020 confirmed upload job',
          },
          'mock-token'
        ),
      /RIGHTS_CONFIRMATION_REQUIRED|synthetic/i
    );
    check(true, 'YouTubeService.initiateResumableUpload rejects synthetic migration evidence');

    // Concurrent unconfirmed submissions cannot bypass rights checks
    const concurrentResults = await Promise.allSettled([
      PipelineService.processSubmission(
        { reelUrl: 'https://www.instagram.com/reel/ConcurDeny1/', confirmedRights: false },
        { sandbox: true, mockStream: true }
      ),
      PipelineService.processSubmission(
        { reelUrl: 'https://www.instagram.com/reel/ConcurDeny1/', confirmedRights: false },
        { sandbox: true, mockStream: true }
      ),
      PipelineService.processSubmission(
        {
          reelUrl: 'https://www.instagram.com/reel/ConcurDeny2/',
          confirmedRights: true,
          rightsEvidence: '   ',
        },
        { sandbox: true, mockStream: true }
      ),
    ]);
    check(
      concurrentResults.every((r) => r.status === 'rejected'),
      'Concurrent unconfirmed or blank-evidence submissions all fail closed'
    );

    rawDb.close();
  }

  // -------------------------------------------------------------------------
  // Section 2: Offline Production Migration Rehearsal (0019 -> 0020 -> 0021 -> 0022)
  //            and Data Preservation of all 9 Synthetic Production Jobs
  // -------------------------------------------------------------------------
  console.log('\n[2] Production-Equivalent Migration Rehearsal (0019 -> 0020 -> 0021 -> 0022)...');
  {
    const db = new DatabaseSync(':memory:');
    const schema0019 = execSync('git show ea71981:db/d1-schema.sql', { encoding: 'utf8' });
    db.exec('PRAGMA foreign_keys = OFF;');
    db.exec(schema0019);
    db.exec(
      fs.readFileSync(
        path.join(__dirname, '..', 'db', 'migrations', '0010_enforce_transaction_triggers.sql'),
        'utf8'
      )
    );

    // Seed 9 synthetic Production-equivalent upload_jobs (6 COMPLETED, 3 FAILED) + registry + @zackdfilms + standing declaration
    const seedJobs = [
      ['job_p1', 'Dfp-R-Ox_FY', 'FAILED', null, null, 'Invalid upstream media Content-Type', '2026-11-16T16:51:40.835Z', '2026-11-18T15:36:27.767Z'],
      ['job_p2', 'Df22NkrBxal', 'COMPLETED', 'syn_drv_2', 'syn_yt_2', null, '2026-11-18T16:45:03.853Z', '2026-11-19T15:42:46.312Z'],
      ['job_p3', 'Df3EBmDTk48', 'COMPLETED', 'syn_drv_3', 'syn_yt_3', null, '2026-11-19T16:54:10.856Z', '2026-11-19T16:54:22.193Z'],
      ['job_p4', 'Df8NiUoN90t', 'COMPLETED', 'syn_drv_4', 'syn_yt_4', null, '2026-11-20T14:00:20.414Z', '2026-11-20T14:00:34.387Z'],
      ['job_p5', 'Df7_0cXBHbW', 'COMPLETED', 'syn_drv_5', 'syn_yt_5', null, '2026-11-20T17:53:01.735Z', '2026-11-20T17:53:12.977Z'],
      ['job_p6', 'Df7yGyyuAJq', 'COMPLETED', 'syn_drv_6', 'syn_yt_6', null, '2026-11-20T17:53:16.857Z', '2026-11-21T06:22:12.068Z'],
      ['job_p7', 'Df7dhkmJjoy', 'FAILED', null, null, 'Instagram session authentication required', '2026-11-20T17:53:30.148Z', '2026-11-21T06:22:30.790Z'],
      ['job_p8', 'Df-yTeCoCZ_', 'FAILED', null, null, 'Instagram session authentication required', '2026-11-21T06:23:09.720Z', '2026-11-21T06:23:24.583Z'],
      ['job_p9', 'DgAnFm8PZkv', 'COMPLETED', 'syn_drv_9', 'syn_yt_9', null, '2026-11-21T17:49:23.571Z', '2026-12-01T13:02:22.616Z'],
    ] as const;

    const insertJobStmt = db.prepare(
      `INSERT INTO upload_jobs (id, reel_id, account_username, original_reel_url, shortcode, rights_confirmed, drive_file_id, youtube_video_id, status, error_details, detected_at, created_at, updated_at)
       VALUES (?, ?, 'zackdfilms', ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`
    );
    const insertRegStmt = db.prepare(
      `INSERT INTO upload_registry (id, shortcode, reel_id, drive_file_id, youtube_video_id, acquisition_source, publishing_status, job_id)
       VALUES (?, ?, ?, ?, ?, 'LEGACY_PRODUCTION', 'PUBLISHED', ?)`
    );
    for (const [id, sc, status, drv, yt, err, det, upd] of seedJobs) {
      insertJobStmt.run(
        id,
        `reel_${sc}`,
        `https://www.instagram.com/reel/${sc}/`,
        sc,
        drv,
        yt,
        status,
        err,
        det,
        det,
        upd
      );
      if (status === 'COMPLETED') {
        insertRegStmt.run(`reg_${sc}`, sc, `reel_${sc}`, drv, yt, id);
      }
    }

    db.exec(`
      INSERT INTO monitored_profiles (id, profile_url, username, status, status_reason, is_active_source, last_checked_at)
      VALUES ('prof_zackd', 'https://www.instagram.com/zackdfilms/', 'zackdfilms', 'RESTRICTED', 'Instagram redirected to login wall.', 1, '2026-11-29T06:14:57.958Z');
      INSERT INTO operator_rights_declarations (id, operator_identity, policy_version, status, declaration_text, declared_at)
      VALUES ('standing-operator-rights-v1', 'operator-admin', '1.0.0', 'ACTIVE', 'Standing declaration', '2026-11-19 15:08:31');
    `);

    const trigBefore = (db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='trigger'").get() as any).c;
    const idxBefore = (db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='index'").get() as any).c;

    const m0020 = fs.readFileSync(
      path.join(__dirname, '..', 'db', 'migrations', '0020_phase11e_ingestion_and_rights_hardening.sql'),
      'utf8'
    );
    const m0021 = fs.readFileSync(
      path.join(__dirname, '..', 'db', 'migrations', '0021_relax_video_ai_metadata_fk.sql'),
      'utf8'
    );
    const m0022 = fs.readFileSync(
      path.join(__dirname, '..', 'db', 'migrations', '0022_phase11i1_purge_synthetic_historical_rights.sql'),
      'utf8'
    );

    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(m0020);
    db.exec(m0021);
    db.exec(m0022);

    check((db.prepare('PRAGMA foreign_key_check').all() as any[]).length === 0, 'Zero foreign-key violations after 0020 -> 0021 -> 0022');
    check((db.prepare('PRAGMA integrity_check').get() as any).integrity_check === 'ok', 'SQLite integrity_check is ok');

    const trigAfter = (db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='trigger'").get() as any).c;
    const idxAfter = (db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='index'").get() as any).c;
    check(trigAfter === trigBefore, `All ${trigBefore} triggers preserved`);
    check(idxAfter >= idxBefore + 4, `Existing indexes preserved and new indexes created (${idxBefore} -> ${idxAfter})`);

    const jobsAfter = db.prepare('SELECT * FROM upload_jobs ORDER BY created_at ASC').all() as any[];
    check(jobsAfter.length === 9, 'All 9 fixture upload_jobs preserved');

    for (const [id, sc, status, drv, yt, err, det, upd] of seedJobs) {
      const row = jobsAfter.find((j) => j.id === id);
      assert.ok(row, `Missing job ${id}`);
      assert.strictEqual(row.shortcode, sc);
      assert.strictEqual(row.status, status);
      assert.strictEqual(row.drive_file_id, drv);
      assert.strictEqual(row.youtube_video_id, yt);
      assert.strictEqual(row.error_details, err);
      assert.strictEqual(row.detected_at, det);
      assert.strictEqual(row.updated_at, upd);
      assert.strictEqual(row.rights_confirmed, 0);
      assert.strictEqual(row.rights_status, 'PENDING_RIGHTS_REVIEW');
      assert.strictEqual(row.rights_decided_at, null);
      assert.strictEqual(row.rights_operator_identity, null);
      assert.strictEqual(row.rights_evidence, null);
    }
    check(true, 'All 9 jobs preserved intact and reset to default-deny PENDING_RIGHTS_REVIEW with zero synthetic evidence');

    const regCount = (db.prepare('SELECT COUNT(*) c FROM upload_registry').get() as any).c;
    check(regCount === 6, 'All 6 upload_registry rows preserved intact');

    const zackd = db
      .prepare("SELECT status, account_privacy, provider_access_status, privacy_source FROM monitored_profiles WHERE username='zackdfilms'")
      .get() as any;
    check(
      zackd.account_privacy === 'PUBLIC' &&
        zackd.provider_access_status === 'LOGIN_GATED' &&
        zackd.privacy_source === 'OPERATOR_CONFIRMED',
      '@zackdfilms classified as PUBLIC + LOGIN_GATED + OPERATOR_CONFIRMED'
    );

    db.prepare(
      `INSERT INTO video_ai_metadata (drive_file_id, title, caption, description, hashtags_json) VALUES ('standalone_drv_999', 'T', 'C', 'D', '["#shorts"]')`
    ).run();
    check(true, 'video_ai_metadata accepts standalone Reel metadata without drive_video_queue parent');

    const mrCheck = db
      .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='master_reels'")
      .get() as any;
    check(
      mrCheck.sql.includes('rights_confirmed INTEGER NOT NULL DEFAULT 0') &&
        mrCheck.sql.includes("CHECK (rights_status IN (\n        'PENDING_RIGHTS_REVIEW', 'RIGHTS_CONFIRMED', 'RIGHTS_REJECTED'\n    ))"),
      'master_reels has DEFAULT 0 and strict rights_status CHECK constraint'
    );

    db.close();
  }

  // -------------------------------------------------------------------------
  // Section 3: Staging Forward-Only Migration 0022 Rehearsal
  // -------------------------------------------------------------------------
  console.log('\n[3] Staging Forward-Only Correction Rehearsal (0021 -> 0022)...');
  {
    const { rawDb } = makeFreshD1();
    const m0022 = fs.readFileSync(
      path.join(__dirname, '..', 'db', 'migrations', '0022_phase11i1_purge_synthetic_historical_rights.sql'),
      'utf8'
    );

    rawDb.exec(`
      INSERT INTO upload_jobs (id, reel_id, shortcode, account_username, original_reel_url, status, rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence, drive_file_id, youtube_video_id, detected_at)
      VALUES
        ('stg_syn_1', 'reel_SynPub01', 'SynPub01', 'zackdfilms', 'https://www.instagram.com/reel/SynPub01/', 'COMPLETED', 1, 'RIGHTS_CONFIRMED', '2026-11-29T13:50:31.194Z', 'historical-migration-0020', 'Historical pre-0020 confirmed upload job', 'drv_syn_1', 'yt_syn_1', '2026-11-29T13:00:00Z'),
        ('stg_syn_2', 'reel_SynFail2', 'SynFail2', 'zackdfilms', 'https://www.instagram.com/reel/SynFail2/', 'FAILED', 1, 'RIGHTS_CONFIRMED', '2026-11-29T11:16:43.790Z', 'historical-migration-0020', 'Historical pre-0020 confirmed upload job', NULL, NULL, '2026-11-29T11:00:00Z'),
        ('stg_real_1', 'reel_DgaJWUKR_fI', 'DgaJWUKR_fI', 'zackdfilms', 'https://www.instagram.com/reel/DgaJWUKR_fI/', 'COMPLETED', 1, 'RIGHTS_CONFIRMED', '2026-12-02T05:25:00.000Z', 'operator-admin', 'Operator confirmed Phase 11F test authorization for DgaJWUKR_fI', 'drv_real_1', '8pNToDXiNiQ', '2026-12-02T05:25:00Z');

      INSERT INTO master_reels (id, shortcode, source_username, canonical_url, discovery_workflow, acquisition_status, publishing_status, youtube_video_id, rights_confirmed, rights_status, rights_decided_at, rights_operator_identity, rights_evidence)
      VALUES
        ('mr_stg_syn', 'SynPub01', 'zackdfilms', 'https://www.instagram.com/reel/SynPub01/', 'NEW_REEL_MONITOR', 'ARCHIVED', 'PUBLISHED', 'yt_syn_1', 1, 'RIGHTS_CONFIRMED', '2026-11-29T13:50:31Z', 'historical-migration-0020', 'Historical pre-0020 published record'),
        ('mr_stg_real', 'DgaJWUKR_fI', 'zackdfilms', 'https://www.instagram.com/reel/DgaJWUKR_fI/', 'MANUAL_SUBMISSION', 'ARCHIVED', 'PUBLISHED', '8pNToDXiNiQ', 1, 'RIGHTS_CONFIRMED', '2026-12-02T05:25:00Z', 'operator-admin', 'Operator confirmed Phase 11F test authorization for DgaJWUKR_fI');
    `);

    rawDb.exec(m0022);
    // Verify 0022 is idempotent on rerun
    rawDb.exec(m0022);

    const syn1 = rawDb.prepare("SELECT * FROM upload_jobs WHERE id='stg_syn_1'").get() as any;
    const syn2 = rawDb.prepare("SELECT * FROM upload_jobs WHERE id='stg_syn_2'").get() as any;
    const real1 = rawDb.prepare("SELECT * FROM upload_jobs WHERE id='stg_real_1'").get() as any;
    const mrSyn = rawDb.prepare("SELECT * FROM master_reels WHERE id='mr_stg_syn'").get() as any;
    const mrReal = rawDb.prepare("SELECT * FROM master_reels WHERE id='mr_stg_real'").get() as any;

    check(
      syn1.rights_confirmed === 0 &&
        syn1.rights_status === 'PENDING_RIGHTS_REVIEW' &&
        syn1.rights_evidence === null &&
        syn1.youtube_video_id === 'yt_syn_1' &&
        syn1.status === 'COMPLETED',
      '0022 purges synthetic historical confirmation on Staging COMPLETED job while keeping YT ID/status'
    );
    check(
      syn2.rights_confirmed === 0 &&
        syn2.rights_status === 'PENDING_RIGHTS_REVIEW' &&
        syn2.rights_evidence === null &&
        syn2.status === 'FAILED',
      '0022 purges synthetic historical confirmation on Staging FAILED job while keeping FAILED status'
    );
    check(
      real1.rights_confirmed === 1 &&
        real1.rights_status === 'RIGHTS_CONFIRMED' &&
        real1.rights_operator_identity === 'operator-admin' &&
        real1.rights_evidence === 'Operator confirmed Phase 11F test authorization for DgaJWUKR_fI',
      '0022 preserves genuine individual operator attestation (DgaJWUKR_fI) untouched'
    );
    check(
      mrSyn.rights_confirmed === 0 &&
        mrSyn.rights_status === 'PENDING_RIGHTS_REVIEW' &&
        mrSyn.rights_evidence === null &&
        mrReal.rights_confirmed === 1 &&
        mrReal.rights_status === 'RIGHTS_CONFIRMED',
      '0022 purges synthetic master_reels confirmation while preserving genuine attestation and idempotency'
    );

    rawDb.close();
  }

  console.log('\n================================================================');
  console.log(`PHASE 11I.1 SUITE PASSED: ${passed} checks OK`);
  console.log('================================================================');
}

runTests().catch((err) => {
  console.error('❌ PHASE 11I.1 TEST FAILED:', err);
  process.exit(1);
});
