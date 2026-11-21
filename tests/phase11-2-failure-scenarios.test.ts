/**
 * AUTOSHORTS — RC.3 PHASE 11.2 TRANSACTION ROLLBACK & FAILURE SCENARIO TEST SUITE
 * 
 * Tests the 13 specific database-level failure and rollback scenarios:
 * 1.  NULL receipt ID rejected by database constraint.
 * 2.  NULL attempt ID rejected by database constraint.
 * 3.  NULL shortcode rejected by database constraint.
 * 4.  NULL channel ID rejected by database constraint.
 * 5.  NULL attempt tag rejected by database constraint.
 * 6.  NULL signature rejected by database constraint.
 * 7.  Duplicate Reel/attempt receipt rejected by UNIQUE constraint.
 * 8.  Reel update affecting zero rows rolls back entire transaction via triggers.
 * 9.  Checkpoint update affecting zero rows rolls back receipt consumption via triggers.
 * 10. Daily usage unchanged after failed confirmation.
 * 11. Audit records not inserted after failed confirmation.
 * 12. Concurrent confirmations cannot advance checkpoint twice.
 * 13. Replay remains blocked after simulated Worker restart.
 * 
 * Verifies actual database state after every failure, not just returned error messages.
 */

import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { BackfillRepository } from '../src/server/backfill/BackfillRepository';
import { createSqliteD1Adapter, setD1Database } from '../src/server/db/d1Client';
import {
  signUploadReceipt,
  VerifiedUploadReceipt,
} from '../src/server/backfill/uploadProvenance';

describe('AutoShorts RC.3 — Database-Level Transaction Rollback & Failure Scenarios', () => {
  let rawDb: DatabaseSync;
  let d1Adapter: any;
  const testSecret = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';

  const PROFILE_ID = 'prof_fail_test_01';
  const CHANNEL_ID = 'UC_TEST_FAILURE_CHANNEL_01';

  function makeTestReceipt(params: {
    receiptId?: string;
    profileId?: string;
    reelId?: string;
    shortcode?: string;
    attemptId?: string;
    channelId?: string;
    youtubeVideoId?: string;
    youtubeVideoUrl?: string;
    privacyStatus?: 'private';
    receiptType?: 'PRODUCTION_VERIFIED';
    verifiedAt?: number;
    expiresAt?: number;
    attemptTag?: string;
  }): VerifiedUploadReceipt {
    const verifiedAt = params.verifiedAt ?? Date.now();
    const expiresAt = params.expiresAt ?? verifiedAt + 86400000;
    const rawPayload = {
      receiptId: params.receiptId ?? `rcpt_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      receiptType: params.receiptType ?? ('PRODUCTION_VERIFIED' as const),
      profileId: params.profileId ?? PROFILE_ID,
      reelId: params.reelId ?? 'reel_fail_01',
      shortcode: params.shortcode ?? 'SHORT_01',
      attemptId: params.attemptId ?? `att_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      channelId: params.channelId ?? CHANNEL_ID,
      youtubeVideoId: params.youtubeVideoId ?? 'video_test_id',
      youtubeVideoUrl: params.youtubeVideoUrl ?? `https://youtube.com/shorts/${params.youtubeVideoId ?? 'video_test_id'}`,
      privacyStatus: params.privacyStatus ?? ('private' as const),
      attemptTag: params.attemptTag ?? 'rc3-failure-test',
      verifiedAt,
      expiresAt,
    };
    const signature = signUploadReceipt(rawPayload, testSecret);
    return {
      ...rawPayload,
      signature,
    };
  }

  before(() => {
    // Set isolated test environment
    process.env.RECEIPT_SIGNING_SECRET = testSecret;
    process.env.AUTOSHORTS_PRODUCTION_MODE = 'false';

    // Initialize in-memory SQLite with production d1-schema.sql
    rawDb = new DatabaseSync(':memory:');
    const schemaPath = path.resolve(__dirname, '../db/d1-schema.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    rawDb.exec(schemaSql);

    d1Adapter = createSqliteD1Adapter(rawDb);
    setD1Database(d1Adapter);
  });

  beforeEach(() => {
    // Reset isolate caches
    BackfillRepository.consumedReceiptIds.clear();

    // Clean tables
    rawDb.exec(`
      DELETE FROM ig_backfill_upload_attempts;
      DELETE FROM ig_backfill_daily_usage;
      DELETE FROM ig_backfill_consumed_receipts;
      DELETE FROM ig_backfill_reels;
      DELETE FROM ig_backfill_checkpoints;
      DELETE FROM ig_backfill_profiles;
    `);

    // Insert baseline test profile
    rawDb.exec(`
      INSERT INTO ig_backfill_profiles (
        id, profile_url, username, authorization_status, is_active, is_paused
      ) VALUES (
        '${PROFILE_ID}', 'https://instagram.com/fail_test_user', 'fail_test_user', 'AUTHORIZED', 1, 0
      );

      INSERT INTO ig_backfill_checkpoints (
        profile_id, last_completed_position, total_inventory_count, status
      ) VALUES (
        '${PROFILE_ID}', 0, 10, 'IDLE'
      );

      INSERT INTO ig_backfill_reels (
        id, profile_id, shortcode, canonical_url, published_at, discovery_provider,
        queue_type, historical_position, processing_status, retry_count
      ) VALUES (
        'reel_fail_01', '${PROFILE_ID}', 'SHORT_01', 'https://instagram.com/reel/SHORT_01',
        1700000001, 'HTML_PARSE', 'HISTORICAL', 1, 'PROCESSING', 0
      ), (
        'reel_fail_02', '${PROFILE_ID}', 'SHORT_02', 'https://instagram.com/reel/SHORT_02',
        1700000002, 'HTML_PARSE', 'HISTORICAL', 2, 'PENDING', 0
      );
    `);
  });

  // --------------------------------------------------------------------------
  // Test 1: NULL receipt ID rejected by database NOT NULL constraint
  // --------------------------------------------------------------------------
  it('1. Rejects NULL receipt ID at database level and rolls back', async () => {
    const raw = rawDb;
    assert.throws(
      () => {
        raw.prepare(`
          INSERT INTO ig_backfill_consumed_receipts (
            receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
            channel_id, youtube_video_id, youtube_video_url, privacy_status,
            attempt_tag, verified_at, expires_at, signature
          ) VALUES (
            NULL, 'PRODUCTION_VERIFIED', '${PROFILE_ID}', 'reel_fail_01', 'SHORT_01',
            'att_null_rcpt', '${CHANNEL_ID}', 'vid_1234567', 'https://...', 'private',
            'tag_null', 1000, 2000, 'sig'
          )
        `).run();
      },
      (err: any) => err.message.includes('NOT NULL') && err.message.includes('receipt_id')
    );

    // Verify database state: 0 rows inserted
    const count = raw.prepare('SELECT COUNT(*) as count FROM ig_backfill_consumed_receipts').get() as any;
    assert.equal(count.count, 0, 'No consumed receipt record should exist after NOT NULL failure');
  });

  // --------------------------------------------------------------------------
  // Test 2: NULL attempt ID rejected by database NOT NULL constraint
  // --------------------------------------------------------------------------
  it('2. Rejects NULL attempt ID at database level and rolls back', async () => {
    const raw = rawDb;
    assert.throws(
      () => {
        raw.prepare(`
          INSERT INTO ig_backfill_consumed_receipts (
            receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
            channel_id, youtube_video_id, youtube_video_url, privacy_status,
            attempt_tag, verified_at, expires_at, signature
          ) VALUES (
            'rcpt_test_2', 'PRODUCTION_VERIFIED', '${PROFILE_ID}', 'reel_fail_01', 'SHORT_01',
            NULL, '${CHANNEL_ID}', 'vid_1234567', 'https://...', 'private',
            'tag_null', 1000, 2000, 'sig'
          )
        `).run();
      },
      (err: any) => err.message.includes('NOT NULL') && err.message.includes('attempt_id')
    );

    const count = raw.prepare('SELECT COUNT(*) as count FROM ig_backfill_consumed_receipts').get() as any;
    assert.equal(count.count, 0, 'No consumed receipt record should exist');
  });

  // --------------------------------------------------------------------------
  // Test 3: NULL shortcode rejected by database NOT NULL constraint
  // --------------------------------------------------------------------------
  it('3. Rejects NULL shortcode at database level and rolls back', async () => {
    const raw = rawDb;
    assert.throws(
      () => {
        raw.prepare(`
          INSERT INTO ig_backfill_consumed_receipts (
            receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
            channel_id, youtube_video_id, youtube_video_url, privacy_status,
            attempt_tag, verified_at, expires_at, signature
          ) VALUES (
            'rcpt_test_3', 'PRODUCTION_VERIFIED', '${PROFILE_ID}', 'reel_fail_01', NULL,
            'att_test_3', '${CHANNEL_ID}', 'vid_1234567', 'https://...', 'private',
            'tag_null', 1000, 2000, 'sig'
          )
        `).run();
      },
      (err: any) => err.message.includes('NOT NULL') && err.message.includes('shortcode')
    );

    const count = raw.prepare('SELECT COUNT(*) as count FROM ig_backfill_consumed_receipts').get() as any;
    assert.equal(count.count, 0);
  });

  // --------------------------------------------------------------------------
  // Test 4: NULL channel ID rejected by database NOT NULL constraint
  // --------------------------------------------------------------------------
  it('4. Rejects NULL channel ID at database level and rolls back', async () => {
    const raw = rawDb;
    assert.throws(
      () => {
        raw.prepare(`
          INSERT INTO ig_backfill_consumed_receipts (
            receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
            channel_id, youtube_video_id, youtube_video_url, privacy_status,
            attempt_tag, verified_at, expires_at, signature
          ) VALUES (
            'rcpt_test_4', 'PRODUCTION_VERIFIED', '${PROFILE_ID}', 'reel_fail_01', 'SHORT_01',
            'att_test_4', NULL, 'vid_1234567', 'https://...', 'private',
            'tag_null', 1000, 2000, 'sig'
          )
        `).run();
      },
      (err: any) => err.message.includes('NOT NULL') && err.message.includes('channel_id')
    );

    const count = raw.prepare('SELECT COUNT(*) as count FROM ig_backfill_consumed_receipts').get() as any;
    assert.equal(count.count, 0);
  });

  // --------------------------------------------------------------------------
  // Test 5: NULL attempt tag rejected by database NOT NULL constraint
  // --------------------------------------------------------------------------
  it('5. Rejects NULL attempt tag at database level and rolls back', async () => {
    const raw = rawDb;
    assert.throws(
      () => {
        raw.prepare(`
          INSERT INTO ig_backfill_consumed_receipts (
            receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
            channel_id, youtube_video_id, youtube_video_url, privacy_status,
            attempt_tag, verified_at, expires_at, signature
          ) VALUES (
            'rcpt_test_5', 'PRODUCTION_VERIFIED', '${PROFILE_ID}', 'reel_fail_01', 'SHORT_01',
            'att_test_5', '${CHANNEL_ID}', 'vid_1234567', 'https://...', 'private',
            NULL, 1000, 2000, 'sig'
          )
        `).run();
      },
      (err: any) => err.message.includes('NOT NULL') && err.message.includes('attempt_tag')
    );

    const count = raw.prepare('SELECT COUNT(*) as count FROM ig_backfill_consumed_receipts').get() as any;
    assert.equal(count.count, 0);
  });

  // --------------------------------------------------------------------------
  // Test 6: NULL signature rejected by database NOT NULL constraint
  // --------------------------------------------------------------------------
  it('6. Rejects NULL signature at database level and rolls back', async () => {
    const raw = rawDb;
    assert.throws(
      () => {
        raw.prepare(`
          INSERT INTO ig_backfill_consumed_receipts (
            receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
            channel_id, youtube_video_id, youtube_video_url, privacy_status,
            attempt_tag, verified_at, expires_at, signature
          ) VALUES (
            'rcpt_test_6', 'PRODUCTION_VERIFIED', '${PROFILE_ID}', 'reel_fail_01', 'SHORT_01',
            'att_test_6', '${CHANNEL_ID}', 'vid_1234567', 'https://...', 'private',
            'tag_6', 1000, 2000, NULL
          )
        `).run();
      },
      (err: any) => err.message.includes('NOT NULL') && err.message.includes('signature')
    );

    const count = raw.prepare('SELECT COUNT(*) as count FROM ig_backfill_consumed_receipts').get() as any;
    assert.equal(count.count, 0);
  });

  // --------------------------------------------------------------------------
  // Test 7: Duplicate Reel/attempt receipt rejected by UNIQUE constraint
  // --------------------------------------------------------------------------
  it('7. Rejects duplicate Reel/attempt receipt via UNIQUE(reel_id, attempt_id)', async () => {
    const receipt1 = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_01',
      shortcode: 'SHORT_01',
      attemptId: 'attempt_shared_777',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_pass_1',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_pass_1',
      privacyStatus: 'private',
    });

    // 1st consumption succeeds
    await BackfillRepository.confirmReelUploadSuccess({
      reelId: 'reel_fail_01',
      profileId: PROFILE_ID,
      youtubeVideoId: 'video_pass_1',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_pass_1',
      receipt: receipt1,
    });

    // Create a 2nd receipt with the SAME (reel_id, attempt_id) but different receipt_id
    const raw = rawDb;
    assert.throws(
      () => {
        raw.prepare(`
          INSERT INTO ig_backfill_consumed_receipts (
            receipt_id, receipt_type, profile_id, reel_id, shortcode, attempt_id,
            channel_id, youtube_video_id, youtube_video_url, privacy_status,
            attempt_tag, verified_at, expires_at, signature
          ) VALUES (
            'rcpt_dup_unique_test', 'PRODUCTION_VERIFIED', '${PROFILE_ID}', 'reel_fail_01', 'SHORT_01',
            'attempt_shared_777', '${CHANNEL_ID}', 'video_pass_1', 'https://...', 'private',
            'tag_dup', 1000, 2000, 'sig_dup'
          )
        `).run();
      },
      (err: any) => err.message.includes('UNIQUE constraint failed') || err.message.includes('[STATE_ERROR]')
    );

    // Verify database state: exactly 1 receipt exists
    const count = raw.prepare('SELECT COUNT(*) as count FROM ig_backfill_consumed_receipts').get() as any;
    assert.equal(count.count, 1);
  });

  // --------------------------------------------------------------------------
  // Test 8: Reel update affecting zero rows rolls back entire operation via triggers
  // --------------------------------------------------------------------------
  it('8. Reel update affecting zero rows rolls back entire operation via database triggers', async () => {
    // Put reel_fail_01 into COMPLETED beforehand, so that UPDATE ... WHERE processing_status != 'COMPLETED' matches 0 rows
    rawDb.prepare("UPDATE ig_backfill_reels SET processing_status = 'COMPLETED' WHERE id = 'reel_fail_01'").run();

    const receipt = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_01',
      shortcode: 'SHORT_01',
      attemptId: 'att_zero_reel_update',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_test_08',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_test_08',
      privacyStatus: 'private',
    });

    // Reset daily usage and attempts
    rawDb.prepare('DELETE FROM ig_backfill_daily_usage').run();
    rawDb.prepare('DELETE FROM ig_backfill_upload_attempts').run();
    rawDb.prepare('DELETE FROM ig_backfill_consumed_receipts').run();

    // Trigger trg_validate_receipt_consumption or conditional check aborts transaction
    await assert.rejects(
      async () => {
        await BackfillRepository.confirmReelUploadSuccess({
          reelId: 'reel_fail_01',
          profileId: PROFILE_ID,
          youtubeVideoId: 'video_test_08',
          youtubeVideoUrl: 'https://youtube.com/shorts/video_test_08',
          receipt,
        });
      },
      (err: any) => {
        return (
          err.message.includes('[STATE_ERROR]') ||
          err.message.includes('already COMPLETED') ||
          err.message.includes('0 rows')
        );
      }
    );

    // Verify database state: receipt NOT consumed, daily usage NOT created, audit NOT inserted
    const rcptCount = rawDb.prepare('SELECT COUNT(*) as c FROM ig_backfill_consumed_receipts').get() as any;
    const usageCount = rawDb.prepare('SELECT COUNT(*) as c FROM ig_backfill_daily_usage').get() as any;
    const attemptCount = rawDb.prepare('SELECT COUNT(*) as c FROM ig_backfill_upload_attempts').get() as any;

    assert.equal(rcptCount.c, 0, 'Consumed receipts table must have 0 rows after rollback');
    assert.equal(usageCount.c, 0, 'Daily usage table must have 0 rows after rollback');
    assert.equal(attemptCount.c, 0, 'Upload attempts table must have 0 rows after rollback');
  });

  // --------------------------------------------------------------------------
  // Test 9: Checkpoint update affecting zero rows rolls back receipt consumption
  // --------------------------------------------------------------------------
  it('9. Checkpoint update affecting zero rows rolls back receipt consumption', async () => {
    // Delete checkpoint row for this profile so that UPDATE ig_backfill_checkpoints affects 0 rows
    rawDb.prepare(`DELETE FROM ig_backfill_checkpoints WHERE profile_id = '${PROFILE_ID}'`).run();

    const receipt = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_01',
      shortcode: 'SHORT_01',
      attemptId: 'att_zero_checkpoint_update',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_test_09',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_test_09',
      privacyStatus: 'private',
    });

    await assert.rejects(
      async () => {
        await BackfillRepository.confirmReelUploadSuccess({
          reelId: 'reel_fail_01',
          profileId: PROFILE_ID,
          youtubeVideoId: 'video_test_09',
          youtubeVideoUrl: 'https://youtube.com/shorts/video_test_09',
          receipt,
        });
      },
      (err: any) => {
        return (
          err.message.includes('[STATE_ERROR]') ||
          err.message.includes('Checkpoint was not advanced')
        );
      }
    );

    // Verify complete rollback: receipt NOT consumed, reel is still PROCESSING
    const rcpt = rawDb.prepare("SELECT * FROM ig_backfill_consumed_receipts WHERE receipt_id = ?").get(receipt.receiptId) as any;
    const reel = rawDb.prepare("SELECT processing_status FROM ig_backfill_reels WHERE id = 'reel_fail_01'").get() as any;

    assert.equal(rcpt, undefined, 'Receipt must not be consumed');
    assert.equal(reel.processing_status, 'PROCESSING', 'Reel status must be rolled back to PROCESSING');
  });

  // --------------------------------------------------------------------------
  // Test 10: Daily usage unchanged after failed confirmation
  // --------------------------------------------------------------------------
  it('10. Daily usage count remains completely unchanged after failed confirmation', async () => {
    // Establish initial daily usage = 2
    rawDb.prepare(`
      INSERT INTO ig_backfill_daily_usage (id, profile_id, usage_date, upload_count, max_daily_limit, created_at, updated_at)
      VALUES ('usage_initial_10', '${PROFILE_ID}', '2026-11-21', 2, 5, 'now', 'now')
    `).run();

    // Prepare receipt for an out-of-order reel (reel_fail_02 at pos 2, when checkpoint is at 0)
    const receiptOutOfOrder = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_02',
      shortcode: 'SHORT_02',
      attemptId: 'att_fail_usage_test',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_test_10',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_test_10',
      privacyStatus: 'private',
    });

    await assert.rejects(
      async () => {
        await BackfillRepository.confirmReelUploadSuccess({
          reelId: 'reel_fail_02',
          profileId: PROFILE_ID,
          youtubeVideoId: 'video_test_10',
          youtubeVideoUrl: 'https://youtube.com/shorts/video_test_10',
          receipt: receiptOutOfOrder,
          dateStr: '2026-11-21',
        });
      },
      (err: any) => err.message.includes('Out-of-order') || err.message.includes('[STATE_ERROR]')
    );

    // Verify database state: daily usage is STILL exactly 2!
    const daily = rawDb.prepare("SELECT upload_count FROM ig_backfill_daily_usage WHERE profile_id = ? AND usage_date = '2026-11-21'").get(PROFILE_ID) as any;
    assert.equal(daily.upload_count, 2, 'Daily usage must remain strictly unchanged at 2');
  });

  // --------------------------------------------------------------------------
  // Test 11: Audit records not inserted after failed confirmation
  // --------------------------------------------------------------------------
  it('11. Upload attempt audit records are NOT inserted after failed confirmation', async () => {
    // Initial audit count
    const countBefore = (rawDb.prepare('SELECT COUNT(*) as c FROM ig_backfill_upload_attempts').get() as any).c;
    assert.equal(countBefore, 0);

    const badReceipt = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_02', // Out of order!
      shortcode: 'SHORT_02',
      attemptId: 'att_fail_audit_test',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_test_11',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_test_11',
      privacyStatus: 'private',
    });

    await assert.rejects(async () => {
      await BackfillRepository.confirmReelUploadSuccess({
        reelId: 'reel_fail_02',
        profileId: PROFILE_ID,
        youtubeVideoId: 'video_test_11',
        youtubeVideoUrl: 'https://youtube.com/shorts/video_test_11',
        receipt: badReceipt,
      });
    });

    // Verify database state: 0 audit rows inserted
    const countAfter = (rawDb.prepare('SELECT COUNT(*) as c FROM ig_backfill_upload_attempts').get() as any).c;
    assert.equal(countAfter, 0, 'Audit table must have 0 rows after failed confirmation transaction');
  });

  // --------------------------------------------------------------------------
  // Test 12: Concurrent confirmations cannot advance checkpoint twice
  // --------------------------------------------------------------------------
  it('12. Concurrent confirmations resolve race condition and advance checkpoint exactly once', async () => {
    const receiptA = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_01',
      shortcode: 'SHORT_01',
      attemptId: 'att_concurrent_12a',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_conc_12',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_conc_12',
      privacyStatus: 'private',
    });

    const receiptB = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_01',
      shortcode: 'SHORT_01',
      attemptId: 'att_concurrent_12b',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_conc_12',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_conc_12',
      privacyStatus: 'private',
    });

    // Run confirmations in parallel
    const [resA, resB] = await Promise.allSettled([
      BackfillRepository.confirmReelUploadSuccess({
        reelId: 'reel_fail_01',
        profileId: PROFILE_ID,
        youtubeVideoId: 'video_conc_12',
        youtubeVideoUrl: 'https://youtube.com/shorts/video_conc_12',
        receipt: receiptA,
        dateStr: '2026-11-21',
      }),
      BackfillRepository.confirmReelUploadSuccess({
        reelId: 'reel_fail_01',
        profileId: PROFILE_ID,
        youtubeVideoId: 'video_conc_12',
        youtubeVideoUrl: 'https://youtube.com/shorts/video_conc_12',
        receipt: receiptB,
        dateStr: '2026-11-21',
      }),
    ]);

    // Exactly one must succeed, or if one succeeded first, second was either rejected or safely handled
    const checkpoint = rawDb.prepare("SELECT last_completed_position FROM ig_backfill_checkpoints WHERE profile_id = ?").get(PROFILE_ID) as any;
    assert.equal(checkpoint.last_completed_position, 1, 'Checkpoint must be advanced to position 1 exactly once');

    // Daily usage must be incremented exactly once (from 0 to 1)
    const daily = rawDb.prepare("SELECT upload_count FROM ig_backfill_daily_usage WHERE profile_id = ? AND usage_date = '2026-11-21'").get(PROFILE_ID) as any;
    assert.equal(daily.upload_count, 1, 'Daily upload count must be exactly 1');
  });

  // --------------------------------------------------------------------------
  // Test 13: Replay remains blocked after simulated Worker restart
  // --------------------------------------------------------------------------
  it('13. Replay remains strictly blocked by database even after simulated Worker cold restart', async () => {
    // 1. First confirmation succeeds
    const receipt = makeTestReceipt({
      profileId: PROFILE_ID,
      reelId: 'reel_fail_01',
      shortcode: 'SHORT_01',
      attemptId: 'att_restart_13',
      channelId: CHANNEL_ID,
      youtubeVideoId: 'video_restart_13',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_restart_13',
      privacyStatus: 'private',
    });

    await BackfillRepository.confirmReelUploadSuccess({
      reelId: 'reel_fail_01',
      profileId: PROFILE_ID,
      youtubeVideoId: 'video_restart_13',
      youtubeVideoUrl: 'https://youtube.com/shorts/video_restart_13',
      receipt,
      dateStr: '2026-11-21',
    });

    // Verify receipt exists in database
    const initialCheck = rawDb.prepare('SELECT receipt_id FROM ig_backfill_consumed_receipts WHERE receipt_id = ?').get(receipt.receiptId) as any;
    assert.ok(initialCheck, 'Receipt must be recorded in consumed_receipts table');

    // 2. Simulate Worker cold restart (wipe memory isolate state completely)
    BackfillRepository.consumedReceiptIds.clear();

    // 3. Re-attempt to confirm using the exact same receipt
    await assert.rejects(
      async () => {
        await BackfillRepository.confirmReelUploadSuccess({
          reelId: 'reel_fail_02',
          profileId: PROFILE_ID,
          youtubeVideoId: 'video_restart_13',
          youtubeVideoUrl: 'https://youtube.com/shorts/video_restart_13',
          receipt,
          dateStr: '2026-11-21',
        });
      },
      (err: any) => {
        return (
          err.message.includes('replay attack detected') ||
          err.message.includes('already been consumed') ||
          err.message.includes('[SECURITY_VIOLATION]')
        );
      }
    );

    // 4. Verify database state: exactly 1 consumed receipt record, daily usage count still 1
    const finalCount = (rawDb.prepare('SELECT COUNT(*) as c FROM ig_backfill_consumed_receipts WHERE receipt_id = ?').get(receipt.receiptId) as any).c;
    assert.equal(finalCount, 1, 'Receipt must remain recorded exactly once');

    const daily = rawDb.prepare("SELECT upload_count FROM ig_backfill_daily_usage WHERE profile_id = ? AND usage_date = '2026-11-21'").get(PROFILE_ID) as any;
    assert.equal(daily.upload_count, 1, 'Daily usage count must remain unchanged at 1');
  });
});
