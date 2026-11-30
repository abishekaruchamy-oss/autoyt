import { UploadJob } from '@/types';
import { Repository } from '../db/repository';
import {
  DEFAULT_GEMINI_VIDEO_MODEL,
  GeminiShortsMetadata,
  GeminiVideoAiService,
  MetadataOriginalityError,
} from './geminiVideoAiService';
import {
  MetadataOriginalityValidator,
  resolveYouTubeCategory,
} from '../metadata/originalityValidator';
import { getValidDriveAccessToken } from './googleAuthService';
import { validateAndSanitizeYouTubeMetadata } from '../metadata/TopicMetadataService';

export interface ValidatedAiYouTubeMetadata {
  originalCaption: string | null;
  title: string;
  description: string;
  hashtags: string[];
  keywords: string[];
  tags: string[];
  category: string;
  categoryId: string;
  aiModel: string;
  generatedAt: string;
  generationStatus: 'COMPLETED';
  originalityStatus: 'PASSED';
  originalityReason: string | null;
  similarityScore: number;
  reusedFromCache: boolean;
}

/**
 * Resolves the configured Gemini API key across process.env and OpenNext/Worker env context.
 */
export function resolveGeminiApiKey(explicitKey?: string): string | null {
  if (explicitKey && explicitKey.trim().length > 0) {
    return explicitKey.trim();
  }
  if (process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY.trim().length > 0) {
    return process.env.GEMINI_API_KEY.trim();
  }
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const opennext = require('@opennextjs/cloudflare');
    if (typeof opennext.getCloudflareContext === 'function') {
      const ctx = opennext.getCloudflareContext();
      if (typeof ctx?.env?.GEMINI_API_KEY === 'string' && ctx.env.GEMINI_API_KEY.trim().length > 0) {
        return ctx.env.GEMINI_API_KEY.trim();
      }
    }
  } catch {
    // Not in OpenNext context
  }
  return null;
}

/**
 * Coordinates Gemini multimodal metadata generation, strict originality validation,
 * persistent D1 storage before publishing, idempotent retry reuse, and manual regeneration.
 */
export class AiMetadataCoordinator {
  static parseStringArray(raw?: string | null): string[] {
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((v) => String(v).trim()).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  /**
   * Returns validated saved AI metadata from a job record if present and still valid.
   * Never accepts legacy Instagram-caption fallback titles/descriptions.
   */
  static extractSavedValidatedMetadata(job: UploadJob): ValidatedAiYouTubeMetadata | null {
    if (
      job.ai_generation_status !== 'COMPLETED' ||
      job.ai_originality_status !== 'PASSED' ||
      !job.ai_youtube_title ||
      !job.ai_youtube_description
    ) {
      return null;
    }

    const hashtags = this.parseStringArray(job.ai_hashtags_json);
    const keywords = this.parseStringArray(job.ai_keywords_json);
    const savedTags = this.parseStringArray(job.youtube_tags_json);
    const resolvedTags =
      savedTags.length > 0
        ? savedTags
        : keywords.length > 0
        ? keywords
        : hashtags.map((h) => h.replace(/^#/, ''));
    const categoryOpt = resolveYouTubeCategory(job.ai_youtube_category || job.ai_youtube_category_id);

    const originalCaption = job.original_caption ?? job.caption ?? null;
    const originality = MetadataOriginalityValidator.validate({
      originalCaption,
      title: job.ai_youtube_title,
      description: job.ai_youtube_description,
      hashtags: hashtags.length >= 3 ? hashtags : ['#shorts', ...hashtags],
      keywords,
    });

    if (!originality.passed) {
      return null;
    }

    const sanitized = validateAndSanitizeYouTubeMetadata({
      title: job.ai_youtube_title,
      description: job.ai_youtube_description,
      tags: resolvedTags,
    });

    return {
      originalCaption,
      title: sanitized.title,
      description: sanitized.description,
      hashtags: hashtags.length >= 3 ? hashtags : ['#Shorts', '#AutoShorts', '#Trending'],
      keywords: keywords.length > 0 ? keywords : sanitized.tags,
      tags: sanitized.tags,
      category: categoryOpt.name,
      categoryId: categoryOpt.id,
      aiModel: job.ai_model || DEFAULT_GEMINI_VIDEO_MODEL,
      generatedAt: job.ai_generated_at || job.updated_at,
      generationStatus: 'COMPLETED',
      originalityStatus: 'PASSED',
      originalityReason: job.ai_originality_reason ?? null,
      similarityScore: job.ai_similarity_score ?? originality.similarityScore,
      reusedFromCache: true,
    };
  }

  /**
   * Ensures validated original AI metadata exists for an UploadJob before publishing.
   * - On retries, reuses validated metadata already saved in D1 without extra Gemini calls.
   * - If missing or `forceRegenerate` is true, streams the archived Drive MP4 to Gemini,
   *   validates originality (regenerating up to maxOriginalityAttempts on similarity failure),
   *   and persists all metadata fields before returning.
   * - On failure, marks job as requiring attention and holds publishing (NEVER falls back to Instagram caption).
   */
  static async ensureValidatedMetadataForJob(
    jobId: string,
    options?: {
      driveToken?: string;
      geminiApiKey?: string;
      model?: string;
      forceRegenerate?: boolean;
      holdJobStatusOnFailure?: boolean;
      fetchFn?: typeof fetch;
    }
  ): Promise<ValidatedAiYouTubeMetadata> {
    const job = await Repository.getUploadJobById(jobId);
    if (!job) {
      throw new Error(`Upload job ${jobId} not found.`);
    }

    const shortcode = job.shortcode || job.reel_id.replace(/^reel_/, '');
    const originalCaption = job.original_caption ?? (job.caption || null);

    // Ensure original_caption is preserved distinctly before any downstream status mutations
    if (!job.original_caption && originalCaption) {
      await Repository.updateUploadJob(jobId, { original_caption: originalCaption }).catch(() => null);
    }

    // 1. Reuse validated metadata on retries unless explicit regeneration was requested
    if (!options?.forceRegenerate) {
      const cached = this.extractSavedValidatedMetadata(job);
      if (cached) {
        return cached;
      }
    }

    // 2. Video must already be archived in Google Drive for Gemini multimodal analysis
    if (!job.drive_file_id) {
      const reason = `Cannot analyze video for Reel #${shortcode}: Google Drive archive does not exist yet.`;
      await this.recordMetadataFailure(job, reason, 'FAILED', DEFAULT_GEMINI_VIDEO_MODEL, undefined, options?.holdJobStatusOnFailure);
      throw new Error(`[AI_METADATA_HOLD] ${reason}`);
    }

    const geminiApiKey = resolveGeminiApiKey(options?.geminiApiKey);
    if (!geminiApiKey) {
      const reason = `GEMINI_API_KEY is not configured; cannot generate original YouTube metadata for Reel #${shortcode}. Publishing held safely.`;
      await this.recordMetadataFailure(job, reason, 'FAILED', DEFAULT_GEMINI_VIDEO_MODEL, undefined, options?.holdJobStatusOnFailure);
      throw new Error(`[AI_METADATA_HOLD] ${reason}`);
    }

    let driveToken = options?.driveToken;
    if (!driveToken) {
      try {
        driveToken = await getValidDriveAccessToken();
      } catch (err: any) {
        driveToken = undefined;
        const reason = `Google Drive authorization unavailable for Gemini video analysis: ${err?.message || 'Disconnected'}`;
        await this.recordMetadataFailure(job, reason, 'FAILED', DEFAULT_GEMINI_VIDEO_MODEL, undefined, options?.holdJobStatusOnFailure);
        throw new Error(`[AI_METADATA_HOLD] ${reason}`);
      }
    }

    const targetModel = options?.model || process.env.GEMINI_MODEL || DEFAULT_GEMINI_VIDEO_MODEL;
    const driveFileName = `reel_${shortcode}_${job.account_username || 'creator'}.mp4`;

    try {
      const aiMeta: GeminiShortsMetadata = await GeminiVideoAiService.analyzeDriveVideo({
        driveFileId: job.drive_file_id,
        driveFileName,
        driveAccessToken: driveToken,
        geminiApiKey,
        model: targetModel,
        originalCaption,
        forceRegenerate: true, // UploadJob coordinates its own cache reuse above
        maxTitleLength: 100,
        maxOriginalityAttempts: 3,
        enforceOriginality: true,
        persistToDriveQueueCache: true,
        fetchFn: options?.fetchFn,
      });

      const sanitized = validateAndSanitizeYouTubeMetadata({
        title: aiMeta.title,
        description: aiMeta.description,
        tags: aiMeta.tags,
      });

      const originality = MetadataOriginalityValidator.validate({
        originalCaption,
        title: sanitized.title,
        description: sanitized.description,
        hashtags: aiMeta.hashtags,
        keywords: aiMeta.keywords,
      });

      if (!originality.passed) {
        throw new MetadataOriginalityError(
          originality.reasons.join(' '),
          originality,
          aiMeta.ai_model
        );
      }

      const generatedAt = aiMeta.generated_at || new Date().toISOString();
      const hashtagsJson = JSON.stringify(aiMeta.hashtags);
      const keywordsJson = JSON.stringify(aiMeta.keywords);
      const tagsJson = JSON.stringify(sanitized.tags);
      const categoryOpt = resolveYouTubeCategory(aiMeta.categoryId || aiMeta.category);

      await Repository.updateUploadJob(jobId, {
        original_caption: originalCaption,
        ai_youtube_title: sanitized.title,
        ai_youtube_description: sanitized.description,
        ai_hashtags_json: hashtagsJson,
        ai_keywords_json: keywordsJson,
        ai_youtube_category: categoryOpt.name,
        ai_youtube_category_id: categoryOpt.id,
        ai_model: aiMeta.ai_model,
        ai_generated_at: generatedAt,
        ai_generation_status: 'COMPLETED',
        ai_originality_status: 'PASSED',
        ai_originality_reason: null,
        ai_similarity_score: originality.similarityScore,
        youtube_title: sanitized.title,
        youtube_description: sanitized.description,
        youtube_tags_json: tagsJson,
        error_details: null,
      });

      await Repository.updateMasterReelStatus(shortcode, {
        ai_youtube_title: sanitized.title,
        ai_youtube_description: sanitized.description,
        ai_hashtags_json: hashtagsJson,
        ai_keywords_json: keywordsJson,
        ai_youtube_category: categoryOpt.name,
        ai_model: aiMeta.ai_model,
        ai_generated_at: generatedAt,
        ai_generation_status: 'COMPLETED',
        ai_originality_status: 'PASSED',
      }).catch(() => false);

      await Repository.logActivity(
        'AI_METADATA_GENERATED',
        `Generated original YouTube metadata for Reel #${shortcode} (${aiMeta.ai_model}, category=${categoryOpt.name}, similarity=${(
          originality.similarityScore * 100
        ).toFixed(0)}%)`,
        job.account_username,
        {
          jobId,
          shortcode,
          aiModel: aiMeta.ai_model,
          category: categoryOpt.name,
          categoryId: categoryOpt.id,
          similarityScore: originality.similarityScore,
          regenerated: Boolean(options?.forceRegenerate),
        }
      );

      return {
        originalCaption,
        title: sanitized.title,
        description: sanitized.description,
        hashtags: aiMeta.hashtags,
        keywords: aiMeta.keywords,
        tags: sanitized.tags,
        category: categoryOpt.name,
        categoryId: categoryOpt.id,
        aiModel: aiMeta.ai_model,
        generatedAt,
        generationStatus: 'COMPLETED',
        originalityStatus: 'PASSED',
        originalityReason: null,
        similarityScore: originality.similarityScore,
        reusedFromCache: false,
      };
    } catch (err: any) {
      const isOrigFail = err instanceof MetadataOriginalityError;
      const reason = err?.message || 'Gemini metadata generation failed';
      await this.recordMetadataFailure(
        job,
        reason,
        isOrigFail ? 'VALIDATION_FAILED' : 'FAILED',
        isOrigFail ? err.aiModel : targetModel,
        isOrigFail ? err.originality.similarityScore : undefined,
        options?.holdJobStatusOnFailure
      );
      throw new Error(`[AI_METADATA_HOLD] ${reason}`);
    }
  }

  private static async recordMetadataFailure(
    job: UploadJob,
    reason: string,
    generationStatus: 'VALIDATION_FAILED' | 'FAILED',
    aiModel: string,
    similarityScore?: number,
    holdJobStatus: boolean = true
  ): Promise<void> {
    const shortcode = job.shortcode || job.reel_id.replace(/^reel_/, '');
    const nowIso = new Date().toISOString();
    const nextStatus =
      holdJobStatus && !job.youtube_video_id && job.status !== 'COMPLETED'
        ? job.drive_file_id
          ? 'STORED_IN_DRIVE'
          : 'MEDIA_AVAILABLE'
        : undefined;

    await Repository.updateUploadJob(job.id, {
      ...(nextStatus ? { status: nextStatus } : {}),
      original_caption: job.original_caption ?? (job.caption || null),
      ai_model: aiModel,
      ai_generated_at: nowIso,
      ai_generation_status: generationStatus,
      ai_originality_status: 'FAILED',
      ai_originality_reason: reason,
      ai_similarity_score: similarityScore ?? null,
      error_details: `[AI_METADATA_HOLD] ${reason}`,
    });

    await Repository.updateMasterReelStatus(shortcode, {
      ai_model: aiModel,
      ai_generated_at: nowIso,
      ai_generation_status: generationStatus,
      ai_originality_status: 'FAILED',
      last_error: `[AI_METADATA_HOLD] ${reason}`,
    }).catch(() => false);

    await Repository.logActivity(
      'AI_METADATA_HELD',
      `Held Reel #${shortcode} publishing (${generationStatus}): ${reason}`,
      job.account_username,
      {
        jobId: job.id,
        shortcode,
        generationStatus,
        aiModel,
        similarityScore: similarityScore ?? null,
      }
    );
  }
}
