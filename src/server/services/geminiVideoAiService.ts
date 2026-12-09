import { resolveSafeFetch } from '@/lib/security';
import { GoogleDriveService } from './googleDriveService';
import { Repository } from '../db/repository';
import { VideoAiMetadata } from '@/types';
import {
  MetadataOriginalityValidator,
  OriginalityValidationResult,
  resolveYouTubeCategory,
  YOUTUBE_CATEGORIES,
} from '../metadata/originalityValidator';

export interface GeminiShortsMetadata {
  title: string;
  caption: string;
  description: string;
  hashtags: string[];
  tags: string[];
  keywords: string[];
  category: string;
  categoryId: string;
  ai_model: string;
  generated_at: string;
  originality?: OriginalityValidationResult;
}

export interface AnalyzeDriveVideoOptions {
  driveFileId: string;
  driveFileName: string;
  driveAccessToken: string;
  geminiApiKey: string;
  model?: string;
  originalCaption?: string | null;
  forceRegenerate?: boolean;
  maxTitleLength?: number;
  maxOriginalityAttempts?: number;
  enforceOriginality?: boolean;
  persistToDriveQueueCache?: boolean;
  fetchFn?: typeof fetch;
  skipProviderDeletion?: boolean; // For testing verification of deletion
}

export class MetadataOriginalityError extends Error {
  readonly originality: OriginalityValidationResult;
  readonly aiModel: string;

  constructor(
    message: string,
    originality: OriginalityValidationResult,
    aiModel: string
  ) {
    super(message);
    this.name = 'MetadataOriginalityError';
    this.originality = originality;
    this.aiModel = aiModel;
  }
}

export const DEFAULT_GEMINI_VIDEO_MODEL = 'gemini-3.8-flash';
const SUPPORTED_GEMINI_VIDEO_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash-lite',
] as const;

export class VideoAiMetadataValidator {
  /**
   * Validates and sanitizes raw AI response text into structured Shorts metadata.
   */
  static parseAndValidate(
    rawText: string,
    modelName: string = DEFAULT_GEMINI_VIDEO_MODEL,
    options?: { maxTitleLength?: number }
  ): GeminiShortsMetadata {
    if (!rawText || typeof rawText !== 'string') {
      throw new Error('AI response text is empty or invalid');
    }

    const maxTitleLength = options?.maxTitleLength ?? 70;

    // Strip markdown code fences if present (```json ... ```)
    let cleanJson = rawText.trim();
    if (cleanJson.startsWith('```')) {
      cleanJson = cleanJson
        .replace(/^```(?:json)?\s*/i, '')
        .replace(/\s*```$/, '')
        .trim();
    }

    let parsed: any;
    try {
      parsed = JSON.parse(cleanJson);
    } catch (err: any) {
      throw new Error(
        `Failed to parse AI output as JSON: ${err.message}. Raw: ${cleanJson.slice(0, 100)}`
      );
    }

    // Validate title
    if (!parsed.title || typeof parsed.title !== 'string' || parsed.title.trim().length === 0) {
      throw new Error('Invalid or missing title in AI metadata');
    }
    const title = parsed.title.trim().replace(/@[A-Za-z0-9_.]+/g, '').replace(/\s+/g, ' ').trim();
    if (!title) {
      throw new Error('Invalid or missing title after sanitization');
    }
    if (title.length > maxTitleLength) {
      throw new Error(`Title exceeds ${maxTitleLength} characters (${title.length}): "${title}"`);
    }

    // Caption / summary
    const rawCaption =
      typeof parsed.caption === 'string' && parsed.caption.trim().length > 0
        ? parsed.caption.trim()
        : typeof parsed.summary === 'string' && parsed.summary.trim().length > 0
        ? parsed.summary.trim()
        : '';
    if (!rawCaption) {
      throw new Error('Invalid or missing caption in AI metadata');
    }
    const caption = rawCaption.replace(/@[A-Za-z0-9_.]+/g, '').trim();

    // Description
    if (!parsed.description || typeof parsed.description !== 'string' || !parsed.description.trim()) {
      throw new Error('Invalid or missing description in AI metadata');
    }
    const description = parsed.description
      .trim()
      .replace(/@[A-Za-z0-9_.]+/g, '')
      .replace(/\s+\|\s*credits?\s*(?:to|:)?.*/gi, '')
      .trim();

    // Hashtags: 3 to 5 items, formatted #tag, lowercase normalized for compatibility while keeping #shorts
    if (!Array.isArray(parsed.hashtags) || parsed.hashtags.length < 3 || parsed.hashtags.length > 5) {
      throw new Error(`Hashtags must contain 3 to 5 items (got ${parsed.hashtags?.length})`);
    }
    const hashtagsSet = new Set<string>();
    for (const h of parsed.hashtags) {
      const clean = String(h).trim().replace(/^#+/, '').replace(/[^A-Za-z0-9_]/g, '');
      if (clean) {
        hashtagsSet.add(`#${clean.toLowerCase()}`);
      }
    }
    const hashtags = Array.from(hashtagsSet).slice(0, 5);
    if (!hashtags.includes('#shorts')) {
      if (hashtags.length >= 5) {
        hashtags[hashtags.length - 1] = '#shorts';
      } else {
        hashtags.unshift('#shorts');
      }
    }
    if (hashtags.length < 3) {
      throw new Error(`Hashtags must contain at least 3 valid items (got ${hashtags.length})`);
    }

    // Keywords / search tags
    const rawKeywords = Array.isArray(parsed.keywords)
      ? parsed.keywords
      : Array.isArray(parsed.tags)
      ? parsed.tags
      : [];
    const rawTags = Array.isArray(parsed.tags) ? parsed.tags : rawKeywords;
    const sanitizeTagList = (items: unknown[]): string[] =>
      Array.from(
        new Set(
          items
            .map((t) => String(t).replace(/^#+/, '').replace(/@[A-Za-z0-9_.]+/g, '').trim().toLowerCase())
            .filter((t) => t.length > 1 && t !== 'credit' && t !== 'credits')
        )
      );

    const keywords = sanitizeTagList(rawKeywords);
    const tags = sanitizeTagList(rawTags.length > 0 ? rawTags : keywords);
    const resolvedCategory = resolveYouTubeCategory(parsed.category || parsed.youtube_category || parsed.youtubeCategory);

    return {
      title,
      caption,
      description,
      hashtags,
      tags,
      keywords: keywords.length > 0 ? keywords : tags,
      category: resolvedCategory.name,
      categoryId: resolvedCategory.id,
      ai_model: modelName,
      generated_at: new Date().toISOString(),
    };
  }
}

export class GeminiVideoAiService {
  /**
   * Verifies if a given Gemini model is officially supported and active.
   */
  static async checkModelAvailability(
    apiKey: string,
    modelName: string,
    fetchFn?: typeof fetch
  ): Promise<boolean> {
    try {
      const safeFetch = resolveSafeFetch(fetchFn);
      const cleanModel = modelName.replace(/^models\//, '');
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}?key=${apiKey}`;
      const res = await safeFetch(url, { signal: AbortSignal.timeout(6000) });
      if (!res.ok) return false;
      const data = (await res.json()) as any;
      return (
        data.name?.includes(cleanModel) &&
        Array.isArray(data.supportedGenerationMethods) &&
        data.supportedGenerationMethods.includes('generateContent')
      );
    } catch {
      return false;
    }
  }

  /**
   * Polls Gemini Files API while an uploaded video transitions from PROCESSING -> ACTIVE.
   */
  static async waitForGeminiFileActive(
    fileName: string,
    geminiApiKey: string,
    fetchFn?: typeof fetch,
    initialState?: string,
    maxWaitMs: number = 25000
  ): Promise<void> {
    if (!initialState || initialState === 'ACTIVE') {
      return;
    }
    if (initialState === 'FAILED') {
      throw new Error(`Gemini file processing failed for ${fileName}`);
    }

    const safeFetch = resolveSafeFetch(fetchFn);
    const cleanName = fileName.startsWith('files/') ? fileName : `files/${fileName}`;
    const deadline = Date.now() + maxWaitMs;
    const maxPolls = 8;

    for (let pollAttempt = 0; pollAttempt < maxPolls && Date.now() < deadline; pollAttempt++) {
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const statusRes = await safeFetch(
        `https://generativelanguage.googleapis.com/v1beta/${cleanName}?key=${geminiApiKey}`,
        { signal: AbortSignal.timeout(8000) }
      );
      if (!statusRes.ok) {
        continue;
      }
      const statusData = (await statusRes.json().catch(() => ({}))) as any;
      const state = statusData.state || statusData.file?.state;
      if (!state || state === 'ACTIVE') {
        return;
      }
      if (state === 'FAILED') {
        throw new Error(`Gemini file processing failed for ${cleanName}`);
      }
    }

    throw new Error(`Timed out waiting for Gemini file ${cleanName} to become ACTIVE.`);
  }

  /**
   * Uploads a video stream from Google Drive directly into the Gemini Files API
   * using bounded in-memory chunk streaming (0 bytes to local disk) aligned to
   * Gemini's mandatory 8 MiB chunk granularity (`X-Goog-Upload-Chunk-Granularity`).
   */
  static async uploadStreamToGeminiFiles(
    streamUrl: string,
    streamAuthHeader: string,
    fileName: string,
    totalBytes: number,
    geminiApiKey: string,
    fetchFn?: typeof fetch
  ): Promise<{ fileUri: string; fileName: string; state?: string }> {
    const safeFetch = resolveSafeFetch(fetchFn);
    const initUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?uploadType=resumable&key=${geminiApiKey}`;
    const initRes = await safeFetch(initUrl, {
      method: 'POST',
      headers: {
        'X-Goog-Upload-Protocol': 'resumable',
        'X-Goog-Upload-Command': 'start',
        'X-Goog-Upload-Header-Content-Length': totalBytes.toString(),
        'X-Goog-Upload-Header-Content-Type': 'video/mp4',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        file: {
          displayName: fileName,
        },
      }),
    });

    if (!initRes.ok) {
      const err = await initRes.text();
      throw new Error(`Failed to initiate Gemini Files resumable upload (HTTP ${initRes.status}): ${err}`);
    }

    const sessionUri = initRes.headers.get('X-Goog-Upload-URL');
    if (!sessionUri) {
      throw new Error('Gemini File API did not return X-Goog-Upload-URL header.');
    }

    // Gemini Files API requires intermediate chunks to match X-Goog-Upload-Chunk-Granularity (8 MiB default).
    const DEFAULT_GEMINI_CHUNK_GRANULARITY = 8 * 1024 * 1024; // 8,388,608 bytes
    const rawGranularity = initRes.headers.get('X-Goog-Upload-Chunk-Granularity');
    const parsedGranularity = rawGranularity ? Number.parseInt(rawGranularity, 10) : NaN;
    const CHUNK_SIZE =
      Number.isFinite(parsedGranularity) && parsedGranularity > 0 && parsedGranularity <= 16 * 1024 * 1024
        ? parsedGranularity
        : DEFAULT_GEMINI_CHUNK_GRANULARITY;

    const driveRes = await safeFetch(streamUrl, {
      headers: { Authorization: streamAuthHeader },
      signal: AbortSignal.timeout(45000),
    });

    if (!driveRes.ok || !driveRes.body) {
      throw new Error(`Failed to fetch Drive media stream (HTTP ${driveRes.status})`);
    }

    const reader = driveRes.body.getReader();
    const initialBufferSize =
      totalBytes > 0 && totalBytes < CHUNK_SIZE ? totalBytes : CHUNK_SIZE;
    let buffer = new Uint8Array(initialBufferSize);
    let bufferOffset = 0;
    let uploadedBytes = 0;
    let createdFileResult: any = null;

    while (true) {
      const { done, value } = await reader.read();

      if (value) {
        let chunkRemaining = value;
        while (chunkRemaining.length > 0) {
          if (bufferOffset + chunkRemaining.length > buffer.length && buffer.length < CHUNK_SIZE) {
            const expanded = new Uint8Array(CHUNK_SIZE);
            expanded.set(buffer.subarray(0, bufferOffset), 0);
            buffer = expanded;
          }
          const spaceInBuffer = CHUNK_SIZE - bufferOffset;
          if (chunkRemaining.length < spaceInBuffer) {
            buffer.set(chunkRemaining, bufferOffset);
            bufferOffset += chunkRemaining.length;
            break;
          } else {
            buffer.set(chunkRemaining.subarray(0, spaceInBuffer), bufferOffset);
            const uploadChunk = buffer.subarray(0, CHUNK_SIZE);
            const isLast = uploadedBytes + CHUNK_SIZE >= totalBytes;

            const chunkRes = await safeFetch(sessionUri, {
              method: 'POST',
              headers: {
                'Content-Length': uploadChunk.byteLength.toString(),
                'X-Goog-Upload-Offset': uploadedBytes.toString(),
                'X-Goog-Upload-Command': isLast ? 'upload, finalize' : 'upload',
              },
              body: uploadChunk as unknown as BodyInit,
            });

            if (!chunkRes.ok) {
              const err = await chunkRes.text();
              throw new Error(`Gemini chunk upload failed (HTTP ${chunkRes.status}): ${err}`);
            }

            if (isLast) {
              createdFileResult = await chunkRes.json();
            }

            uploadedBytes += CHUNK_SIZE;
            chunkRemaining = chunkRemaining.subarray(spaceInBuffer);
            bufferOffset = 0;
          }
        }
      }

      if (done) {
        if (bufferOffset > 0) {
          const lastChunk = buffer.subarray(0, bufferOffset);
          const chunkRes = await safeFetch(sessionUri, {
            method: 'POST',
            headers: {
              'Content-Length': lastChunk.byteLength.toString(),
              'X-Goog-Upload-Offset': uploadedBytes.toString(),
              'X-Goog-Upload-Command': 'upload, finalize',
            },
            body: lastChunk as unknown as BodyInit,
          });

          if (!chunkRes.ok) {
            const err = await chunkRes.text();
            throw new Error(`Gemini final chunk upload failed (HTTP ${chunkRes.status}): ${err}`);
          }
          createdFileResult = await chunkRes.json();
        } else if (!createdFileResult) {
          const finalizeRes = await safeFetch(sessionUri, {
            method: 'POST',
            headers: {
              'Content-Length': '0',
              'X-Goog-Upload-Offset': uploadedBytes.toString(),
              'X-Goog-Upload-Command': 'finalize',
            },
          });
          if (!finalizeRes.ok) {
            const err = await finalizeRes.text();
            throw new Error(`Gemini finalize upload failed (HTTP ${finalizeRes.status}): ${err}`);
          }
          createdFileResult = await finalizeRes.json();
        }
        break;
      }
    }

    if (!createdFileResult || !createdFileResult.file) {
      throw new Error('Gemini Files API upload completed but returned no file metadata.');
    }

    const created = createdFileResult.file;
    await this.waitForGeminiFileActive(created.name, geminiApiKey, safeFetch, created.state);

    return {
      fileUri: created.uri || `https://generativelanguage.googleapis.com/v1beta/${created.name}`,
      fileName: created.name,
      state: created.state || 'ACTIVE',
    };
  }

  /**
   * Deletes a temporary file from Gemini Files API immediately after analysis.
   */
  static async deleteGeminiFile(
    fileName: string,
    geminiApiKey: string,
    fetchFn?: typeof fetch
  ): Promise<boolean> {
    try {
      const safeFetch = resolveSafeFetch(fetchFn);
      const cleanName = fileName.startsWith('files/') ? fileName : `files/${fileName}`;
      const deleteUrl = `https://generativelanguage.googleapis.com/v1beta/${cleanName}?key=${geminiApiKey}`;
      const res = await safeFetch(deleteUrl, { method: 'DELETE' });
      return res.status === 200 || res.status === 204;
    } catch {
      return false;
    }
  }

  private static buildMetadataPrompt(params: {
    originalCaption?: string | null;
    attemptNumber: number;
    rejectionGuidance?: string | null;
  }): string {
    const cleanContext = (params.originalCaption || '').trim();
    const igHashtags = (cleanContext.match(/#[A-Za-z0-9_]+/g) || []).filter(
      (h) => h.toLowerCase() !== '#shorts'
    );
    const allowedCategories = YOUTUBE_CATEGORIES.map((c) => c.name).join(', ');

    return [
      'Analyze this video thoroughly using the actual video frames, visual scenes, actions, spoken audio/narration, and on-screen text as the PRIMARY source.',
      cleanContext
        ? `Optional Instagram background context (DO NOT copy sentences, phrases, structure, synonym swaps, or hashtags from this text): "${cleanContext.slice(0, 400)}"`
        : 'No Instagram context provided; base everything purely on the video.',
      igHashtags.length > 0
        ? `Forbidden Instagram hashtags (never reuse these): ${igHashtags.join(', ')}`
        : '',
      params.rejectionGuidance ? `CORRECTION REQUIRED (Attempt ${params.attemptNumber}): ${params.rejectionGuidance}` : '',
      '',
      'Generate completely ORIGINAL YouTube Shorts metadata formatted strictly as valid JSON with these exact keys:',
      '1. "title": Original, compelling YouTube Shorts title <= 95 characters (strict max 100 chars) grounded in the video content. Do NOT paraphrase or synonym-swap the Instagram caption. Never include @handles or "Credit:".',
      '2. "caption": One concise factual sentence summarizing what happens visually or audibly in the clip.',
      '3. "description": Original 2-3 sentence YouTube description explaining what viewers see in the clip, followed by relevant YouTube hashtags.',
      '4. "hashtags": Array of 3 to 5 relevant YouTube hashtags (always include "#Shorts"; never copy hashtags from Instagram).',
      '5. "keywords": Array of 5 to 10 relevant YouTube search keywords based on video subject matter.',
      `6. "category": Choose the single best YouTube category from: ${allowedCategories}.`,
      '',
      'Strict rules:',
      '- Never invent people, facts, events, or claims unsupported by the video.',
      '- Never do simple synonym replacement of the Instagram caption.',
      '- Write naturally with a fresh angle focused on what happens in the video.',
      '- Return ONLY raw JSON.',
    ]
      .filter(Boolean)
      .join('\n');
  }

  /**
   * Executes one multimodal metadata call across supported current Gemini models.
   */
  private static async generateMetadataCandidate(params: {
    fileUri: string;
    promptText: string;
    geminiApiKey: string;
    preferredModel: string;
    temperature: number;
    maxTitleLength: number;
    skipModels?: Set<string>;
    fetchFn: typeof fetch;
  }): Promise<GeminiShortsMetadata> {
    const modelsToTry = Array.from(
      new Set([params.preferredModel, ...SUPPORTED_GEMINI_VIDEO_MODELS].filter(Boolean))
    ).filter((m) => !params.skipModels?.has(m));

    const payload = {
      contents: [
        {
          role: 'user',
          parts: [
            {
              file_data: {
                file_uri: params.fileUri,
                mime_type: 'video/mp4',
              },
            },
            {
              text: params.promptText,
            },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: params.temperature,
        maxOutputTokens: 2048,
        thinkingConfig: {
          thinkingLevel: 'LOW',
        },
      },
    };

    const safeFetch = resolveSafeFetch(params.fetchFn);
    let aiRes: Response | null = null;
    let resolvedModel = params.preferredModel;
    let lastErrText = '';

    for (const targetModel of modelsToTry) {
      let attempts = 0;
      const maxAttempts = 2;
      let modelSuccess = false;

      while (attempts < maxAttempts) {
        attempts++;
        try {
          const generateUrl = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${params.geminiApiKey}`;
          const res = await safeFetch(generateUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(22000),
          });

          if (res.ok) {
            aiRes = res;
            resolvedModel = targetModel;
            modelSuccess = true;
            break;
          }

          lastErrText = `HTTP ${res.status}: ${await res.text()}`;
          if (res.status === 404 || res.status === 400) {
            params.skipModels?.add(targetModel);
            break;
          }
          if ((res.status === 503 || res.status === 429) && attempts < maxAttempts) {
            await new Promise((resolve) => setTimeout(resolve, attempts * 800));
            continue;
          }
          break;
        } catch (fetchErr: any) {
          lastErrText = fetchErr?.message || String(fetchErr);
          if (attempts < maxAttempts && !/abort|timeout/i.test(lastErrText)) {
            await new Promise((resolve) => setTimeout(resolve, attempts * 800));
            continue;
          }
          break;
        }
      }

      if (modelSuccess && aiRes) {
        break;
      }
    }

    if (!aiRes || !aiRes.ok) {
      throw new Error(`Gemini multimodal analysis failed: ${lastErrText}`);
    }

    const aiData = (await aiRes.json()) as any;
    const rawOutput =
      aiData.candidates?.[0]?.content?.parts?.[0]?.text ||
      aiData.steps?.slice(-1)?.[0]?.content?.[0]?.text ||
      aiData.text ||
      '';

    if (!rawOutput) {
      throw new Error('Gemini API returned empty text response.');
    }

    return VideoAiMetadataValidator.parseAndValidate(rawOutput, resolvedModel, {
      maxTitleLength: params.maxTitleLength,
    });
  }

  /**
   * Full cloud video analysis workflow with zero-local-SSD streaming,
   * originality validation against Instagram caption, and automatic regeneration.
   */
  static async analyzeDriveVideo(options: AnalyzeDriveVideoOptions): Promise<GeminiShortsMetadata> {
    const {
      driveFileId,
      driveFileName,
      driveAccessToken,
      geminiApiKey,
      model = process.env.GEMINI_MODEL || DEFAULT_GEMINI_VIDEO_MODEL,
      originalCaption,
      forceRegenerate = false,
      maxTitleLength = 100,
      maxOriginalityAttempts = 3,
      enforceOriginality = true,
      persistToDriveQueueCache = true,
      fetchFn,
      skipProviderDeletion = false,
    } = options;
    const safeFetch = resolveSafeFetch(fetchFn);

    if (!driveFileId || !driveAccessToken || !geminiApiKey) {
      throw new Error('GeminiVideoAiService.analyzeDriveVideo requires driveFileId, driveAccessToken, and geminiApiKey');
    }

    // 1. Check D1 cache unless forced to regenerate
    if (!forceRegenerate) {
      const cached = await Repository.getVideoAiMetadata(driveFileId);
      if (
        cached &&
        cached.generation_status === 'COMPLETED' &&
        cached.originality_status !== 'FAILED'
      ) {
        let hashtags: string[] = ['#shorts'];
        let tags: string[] = [];
        let keywords: string[] = [];
        try {
          hashtags = JSON.parse(cached.hashtags_json);
          tags = cached.tags_json ? JSON.parse(cached.tags_json) : [];
          keywords = cached.keywords_json ? JSON.parse(cached.keywords_json) : tags;
        } catch {
          hashtags = ['#shorts'];
        }
        const cat = resolveYouTubeCategory(cached.youtube_category || cached.youtube_category_id);
        return {
          title: cached.title,
          caption: cached.caption,
          description: cached.description,
          hashtags,
          tags,
          keywords,
          category: cat.name,
          categoryId: cat.id,
          ai_model: cached.ai_model,
          generated_at: cached.updated_at || cached.created_at,
          originality: {
            passed: true,
            similarityScore: cached.similarity_score ?? 0,
            reasons: [],
            matchedPhrases: [],
            matchedHashtags: [],
            regenerationGuidance: null,
          },
        };
      }
    }

    // 2. Fetch Drive file metadata to get byte size
    const meta = await GoogleDriveService.getFileMetadata(driveFileId, driveAccessToken, safeFetch);
    if (!meta || meta.sizeBytes <= 0) {
      throw new Error(`Invalid or empty file in Google Drive: ${driveFileId}`);
    }

    const driveMediaUrl = GoogleDriveService.getMediaDownloadUrl(driveFileId);
    let uploadedFile: { fileUri: string; fileName: string; state?: string } | null = null;

    try {
      // 3. Stream MP4 directly from Google Drive to Gemini Files API (0 local SSD writes)
      uploadedFile = await this.uploadStreamToGeminiFiles(
        driveMediaUrl,
        `Bearer ${driveAccessToken}`,
        driveFileName,
        meta.sizeBytes,
        geminiApiKey,
        safeFetch
      );

      // 4. Generate and validate originality (auto-regenerate up to maxOriginalityAttempts)
      let rejectionGuidance: string | null = null;
      let lastCandidate: GeminiShortsMetadata | null = null;
      let lastOriginality: OriginalityValidationResult | null = null;
      let stickyPreferredModel = model;
      const skipModels = new Set<string>();

      for (let attempt = 1; attempt <= maxOriginalityAttempts; attempt++) {
        const promptText = this.buildMetadataPrompt({
          originalCaption,
          attemptNumber: attempt,
          rejectionGuidance,
        });

        const candidate = await this.generateMetadataCandidate({
          fileUri: uploadedFile.fileUri,
          promptText,
          geminiApiKey,
          preferredModel: stickyPreferredModel,
          temperature: attempt === 1 ? 0.35 : Math.min(0.85, 0.35 + attempt * 0.2),
          maxTitleLength,
          skipModels,
          fetchFn: safeFetch,
        });
        stickyPreferredModel = candidate.ai_model || stickyPreferredModel;

        const originality = MetadataOriginalityValidator.validate({
          originalCaption,
          title: candidate.title,
          description: candidate.description,
          hashtags: candidate.hashtags,
          keywords: candidate.keywords,
        });

        candidate.originality = originality;
        lastCandidate = candidate;
        lastOriginality = originality;

        if (!enforceOriginality || originality.passed) {
          if (persistToDriveQueueCache) {
            const nowIso = new Date().toISOString();
            const d1Record: VideoAiMetadata = {
              drive_file_id: driveFileId,
              title: candidate.title,
              caption: candidate.caption,
              description: candidate.description,
              hashtags_json: JSON.stringify(candidate.hashtags),
              tags_json: JSON.stringify(candidate.tags),
              original_caption: originalCaption ?? null,
              keywords_json: JSON.stringify(candidate.keywords),
              youtube_category: candidate.category,
              youtube_category_id: candidate.categoryId,
              ai_model: candidate.ai_model,
              generation_status: 'COMPLETED',
              originality_status: originality.passed ? 'PASSED' : 'FAILED',
              originality_reason: originality.reasons.join(' ') || null,
              similarity_score: originality.similarityScore,
              created_at: nowIso,
              updated_at: nowIso,
            };
            // Save best-effort to video_ai_metadata (FK applies only when drive_video_queue row exists)
            await Repository.saveVideoAiMetadata(d1Record).catch(() => false);
          }

          return candidate;
        }

        rejectionGuidance = originality.regenerationGuidance;
      }

      const failModel = lastCandidate?.ai_model || model;
      const failOrig =
        lastOriginality ||
        MetadataOriginalityValidator.validate({
          originalCaption,
          title: lastCandidate?.title || '',
          description: lastCandidate?.description || '',
          hashtags: lastCandidate?.hashtags || [],
        });

      throw new MetadataOriginalityError(
        `Originality validation failed after ${maxOriginalityAttempts} attempts: ${failOrig.reasons.join(' ')}`,
        failOrig,
        failModel
      );
    } finally {
      if (uploadedFile && !skipProviderDeletion) {
        await this.deleteGeminiFile(uploadedFile.fileName, geminiApiKey, safeFetch);
      }
    }
  }
}
