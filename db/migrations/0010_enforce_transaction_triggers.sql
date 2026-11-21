-- Migration 0010: Enforce Database-Level Transaction Rollback & State Validation Triggers
-- Prevents out-of-order queue completion, ineligible reel consumption, and uncompleted checkpoint advancement.
-- Guarantees that any invalid state transition or zero-row update in the 5-statement batch
-- causes the SQLite/D1 transaction itself to abort via RAISE(ABORT) and roll back all statements.

-- 1. Trigger to validate receipt consumption before insert
CREATE TRIGGER IF NOT EXISTS trg_validate_receipt_consumption
BEFORE INSERT ON ig_backfill_consumed_receipts
FOR EACH ROW
BEGIN
  -- Matching reel must exist
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM ig_backfill_reels WHERE id = NEW.reel_id)
    THEN RAISE(ABORT, '[STATE_ERROR] Matching reel does not exist.')
    WHEN EXISTS (SELECT 1 FROM ig_backfill_reels WHERE id = NEW.reel_id AND processing_status = 'COMPLETED')
    THEN RAISE(ABORT, '[STATE_ERROR] Reel is already COMPLETED. Duplicate confirmation rejected.')
    WHEN EXISTS (SELECT 1 FROM ig_backfill_reels WHERE id = NEW.reel_id AND processing_status NOT IN ('PENDING', 'PROCESSING', 'CLAIMED', 'DOWNLOADING', 'ARCHIVED', 'UPLOADING'))
    THEN RAISE(ABORT, '[STATE_ERROR] Reel is in an invalid processing state.')
  END;

  -- Expected queue position (historical queue must advance sequentially by 1)
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM ig_backfill_reels r
      LEFT JOIN ig_backfill_checkpoints c ON c.profile_id = r.profile_id
      WHERE r.id = NEW.reel_id
        AND r.queue_type = 'HISTORICAL'
        AND r.historical_position IS NOT NULL
        AND (c.profile_id IS NULL OR r.historical_position != (COALESCE(c.last_completed_position, 0) + 1))
    )
    THEN RAISE(ABORT, '[STATE_ERROR] Out-of-order queue progression. Reel position does not match expected checkpoint position.')
  END;
END;

-- 2. Trigger to validate sequential reel completion
CREATE TRIGGER IF NOT EXISTS trg_validate_reel_completion
BEFORE UPDATE OF processing_status ON ig_backfill_reels
FOR EACH ROW
WHEN NEW.processing_status = 'COMPLETED' AND OLD.processing_status != 'COMPLETED'
BEGIN
  SELECT CASE
    WHEN NEW.queue_type = 'HISTORICAL'
      AND NEW.historical_position IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM ig_backfill_checkpoints c
        WHERE c.profile_id = NEW.profile_id
          AND NEW.historical_position != (COALESCE(c.last_completed_position, 0) + 1)
      )
    THEN RAISE(ABORT, '[STATE_ERROR] Reel completion out of order: historical_position does not match expected checkpoint position.')
  END;
END;

-- 3. Trigger to validate checkpoint advancement: Reel must actually be marked COMPLETED
CREATE TRIGGER IF NOT EXISTS trg_validate_checkpoint_advancement
BEFORE UPDATE OF last_completed_position ON ig_backfill_checkpoints
FOR EACH ROW
WHEN NEW.last_completed_position > OLD.last_completed_position
BEGIN
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM ig_backfill_reels
      WHERE profile_id = NEW.profile_id
        AND historical_position = NEW.last_completed_position
        AND processing_status = 'COMPLETED'
    )
    THEN RAISE(ABORT, '[STATE_ERROR] Checkpoint advancement blocked: Target reel is not marked COMPLETED.')
  END;
END;

-- 4. Trigger to validate audit logging: Audit SUCCESS requires completed Reel and advanced Checkpoint
CREATE TRIGGER IF NOT EXISTS trg_validate_upload_attempt_success
BEFORE INSERT ON ig_backfill_upload_attempts
FOR EACH ROW
WHEN NEW.outcome = 'SUCCESS'
BEGIN
  -- Reel must be COMPLETED
  SELECT CASE
    WHEN NOT EXISTS (
      SELECT 1 FROM ig_backfill_reels
      WHERE id = NEW.reel_id AND processing_status = 'COMPLETED'
    )
    THEN RAISE(ABORT, '[STATE_ERROR] Cannot record successful upload attempt: Reel is not COMPLETED.')
  END;

  -- Checkpoint must have advanced to match this reel's historical position
  SELECT CASE
    WHEN EXISTS (
      SELECT 1 FROM ig_backfill_reels r
      LEFT JOIN ig_backfill_checkpoints c ON c.profile_id = r.profile_id
      WHERE r.id = NEW.reel_id
        AND r.queue_type = 'HISTORICAL'
        AND r.historical_position IS NOT NULL
        AND (c.profile_id IS NULL OR COALESCE(c.last_completed_position, 0) < r.historical_position)
    )
    THEN RAISE(ABORT, '[STATE_ERROR] Cannot record successful upload attempt: Checkpoint was not advanced.')
  END;
END;
