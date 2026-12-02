-- Migration 0021: Relax video_ai_metadata foreign key on drive_video_queue
-- Allows Reel-pipeline uploads (submitted via /submit-reel or monitored sources) to persist
-- validated Gemini AI metadata directly into video_ai_metadata without requiring a parent row
-- in drive_video_queue, while keeping existing rows completely intact.

CREATE TABLE video_ai_metadata_new (
    drive_file_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    caption TEXT NOT NULL,
    description TEXT NOT NULL,
    hashtags_json TEXT NOT NULL,
    tags_json TEXT,
    ai_model TEXT NOT NULL DEFAULT 'gemini-1.5-flash',
    generation_status TEXT NOT NULL DEFAULT 'COMPLETED',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    original_caption TEXT,
    keywords_json TEXT,
    youtube_category TEXT,
    youtube_category_id TEXT,
    originality_status TEXT DEFAULT 'PENDING',
    originality_reason TEXT,
    similarity_score REAL
);

INSERT OR IGNORE INTO video_ai_metadata_new (
    drive_file_id, title, caption, description, hashtags_json, tags_json,
    ai_model, generation_status, created_at, updated_at,
    original_caption, keywords_json, youtube_category, youtube_category_id,
    originality_status, originality_reason, similarity_score
)
SELECT
    drive_file_id, title, caption, description, hashtags_json, tags_json,
    ai_model, generation_status, created_at, updated_at,
    original_caption, keywords_json, youtube_category, youtube_category_id,
    originality_status, originality_reason, similarity_score
FROM video_ai_metadata;

DROP TABLE video_ai_metadata;
ALTER TABLE video_ai_metadata_new RENAME TO video_ai_metadata;
