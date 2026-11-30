-- Migration 0018: Phase 9 AI Original YouTube Metadata & Manual Immediate Publishing
-- Adds separate storage for original Instagram caption, AI-generated YouTube metadata,
-- originality validation telemetry, Gemini model/timestamp/status, and publishing mode.
-- Safe, additive, and preserves all existing rows, constraints, and indexes.

-- 1. upload_jobs metadata & publishing mode columns
ALTER TABLE upload_jobs ADD COLUMN original_caption TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_youtube_title TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_youtube_description TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_hashtags_json TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_keywords_json TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_youtube_category TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_youtube_category_id TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_model TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_generated_at TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_generation_status TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_originality_status TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_originality_reason TEXT;
ALTER TABLE upload_jobs ADD COLUMN ai_similarity_score REAL;
ALTER TABLE upload_jobs ADD COLUMN publishing_mode TEXT;

-- 2. video_ai_metadata originality, keyword, and category columns
ALTER TABLE video_ai_metadata ADD COLUMN original_caption TEXT;
ALTER TABLE video_ai_metadata ADD COLUMN keywords_json TEXT;
ALTER TABLE video_ai_metadata ADD COLUMN youtube_category TEXT;
ALTER TABLE video_ai_metadata ADD COLUMN youtube_category_id TEXT;
ALTER TABLE video_ai_metadata ADD COLUMN originality_status TEXT DEFAULT 'PENDING';
ALTER TABLE video_ai_metadata ADD COLUMN originality_reason TEXT;
ALTER TABLE video_ai_metadata ADD COLUMN similarity_score REAL;

-- 3. master_reels metadata & publishing mode columns (for unified discovery/old-videos reporting)
ALTER TABLE master_reels ADD COLUMN ai_youtube_title TEXT;
ALTER TABLE master_reels ADD COLUMN ai_youtube_description TEXT;
ALTER TABLE master_reels ADD COLUMN ai_hashtags_json TEXT;
ALTER TABLE master_reels ADD COLUMN ai_keywords_json TEXT;
ALTER TABLE master_reels ADD COLUMN ai_youtube_category TEXT;
ALTER TABLE master_reels ADD COLUMN ai_model TEXT;
ALTER TABLE master_reels ADD COLUMN ai_generated_at TEXT;
ALTER TABLE master_reels ADD COLUMN ai_generation_status TEXT;
ALTER TABLE master_reels ADD COLUMN ai_originality_status TEXT;
ALTER TABLE master_reels ADD COLUMN publishing_mode TEXT;
