-- Migration 0016: Normalize Residual Backfill Daily Limit Defaults to 2/day
-- Non-destructive forward migration: clamps any residual ig_backfill_daily_usage rows with max_daily_limit > 2 down to 2,
-- without modifying existing automation_settings.default_visibility or deleting any historical records.

UPDATE ig_backfill_daily_usage
SET max_daily_limit = 2,
    updated_at = datetime('now')
WHERE max_daily_limit > 2;
