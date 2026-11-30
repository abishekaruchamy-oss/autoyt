-- Migration 0019: Independent Production Manual Publishing Authorization Lock
-- Adds an explicit, server-enforced authorization flag controlling Manual Immediate Publishing
-- (Publish Now) independently of automation_settings.is_enabled and publishing_schedule_settings.is_enabled.
-- Defaults strictly to 0 (OFF) to preserve full publishing safety in Production and Staging.

ALTER TABLE automation_settings ADD COLUMN manual_publish_enabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE automation_settings ADD COLUMN manual_publish_updated_at TEXT;
