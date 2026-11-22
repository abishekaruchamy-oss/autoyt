-- Migration 0011: Flexible Ingestion Sources & Provenance Segregation
-- Adds source selection tracking, diagnostics, and transparent provenance classification.

ALTER TABLE ig_backfill_profiles ADD COLUMN selected_source TEXT;
ALTER TABLE ig_backfill_profiles ADD COLUMN source_diagnostics TEXT;

ALTER TABLE ig_backfill_reels ADD COLUMN source_type TEXT DEFAULT 'UNKNOWN';
ALTER TABLE ig_backfill_reels ADD COLUMN provenance_kind TEXT DEFAULT 'UNKNOWN';
ALTER TABLE ig_backfill_reels ADD COLUMN sha256_checksum TEXT;
