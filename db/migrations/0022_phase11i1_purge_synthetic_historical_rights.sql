-- Migration 0022: Phase 11I.1 Forward-Only Rights Cleanup
-- Purges synthetic historical migration evidence and unsupported pre-0020 rights confirmations
-- across upload_jobs, master_reels, bulk_queue_items, and automation_batch_items.
-- Preserves all job IDs, shortcodes, upload statuses, YouTube video IDs, Drive file IDs,
-- error details, timestamps, and any genuinely documented per-Reel operator attestations.

UPDATE upload_jobs
SET
    rights_confirmed = 0,
    rights_status = 'PENDING_RIGHTS_REVIEW',
    rights_decided_at = NULL,
    rights_operator_identity = NULL,
    rights_evidence = NULL
WHERE
    rights_operator_identity = 'historical-migration-0020'
    OR rights_evidence IS NULL
    OR TRIM(rights_evidence) = ''
    OR rights_evidence LIKE 'Historical pre-0020%'
    OR LOWER(rights_evidence) LIKE '%standing%declaration%'
    OR LOWER(rights_evidence) LIKE '%account-wide rights%';

UPDATE master_reels
SET
    rights_confirmed = 0,
    rights_status = 'PENDING_RIGHTS_REVIEW',
    rights_decided_at = NULL,
    rights_operator_identity = NULL,
    rights_evidence = NULL
WHERE
    rights_operator_identity = 'historical-migration-0020'
    OR rights_evidence IS NULL
    OR TRIM(rights_evidence) = ''
    OR rights_evidence LIKE 'Historical pre-0020%'
    OR LOWER(rights_evidence) LIKE '%standing%declaration%'
    OR LOWER(rights_evidence) LIKE '%account-wide rights%';

UPDATE bulk_queue_items
SET
    rights_confirmed = 0,
    rights_status = 'PENDING_RIGHTS_REVIEW',
    rights_decided_at = NULL,
    rights_operator_identity = NULL,
    rights_evidence = NULL
WHERE
    rights_operator_identity = 'historical-migration-0020'
    OR rights_evidence IS NULL
    OR TRIM(rights_evidence) = ''
    OR rights_evidence LIKE 'Historical pre-0020%'
    OR LOWER(rights_evidence) LIKE '%standing%declaration%'
    OR LOWER(rights_evidence) LIKE '%account-wide rights%';

UPDATE automation_batch_items
SET
    rights_confirmed = 0,
    rights_status = 'PENDING_RIGHTS_REVIEW',
    rights_decided_at = NULL,
    rights_operator_identity = NULL,
    rights_evidence = NULL
WHERE
    rights_operator_identity = 'historical-migration-0020'
    OR rights_evidence IS NULL
    OR TRIM(rights_evidence) = ''
    OR rights_evidence LIKE 'Historical pre-0020%'
    OR LOWER(rights_evidence) LIKE '%standing%declaration%'
    OR LOWER(rights_evidence) LIKE '%account-wide rights%';
