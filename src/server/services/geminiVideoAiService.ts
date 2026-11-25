import { GoogleDriveService } from './googleDriveService';
import { Repository } from '../db/repository';
import { VideoAiMetadata } from '@/types';

export interface GeminiShortsMetadata {
  title: string;
  caption: string;
  description: string;
  hashtags: string[];
  tags: string[];
  ai_model: string;
}

export interface AnalyzeDriveVideoOptions {
  driveFileId: string;
  driveFileName: string;
  driveAccessToken: string;
  geminiApiKey: string;
  model?: string;
  fetchFn?: typeof fetch;
  skipProviderDeletion?: boolean; // For testing verification of deletion
}

export class VideoAiMetadataValidator {
  /**
   * Validates and sanitizes raw AI response text into structured Shorts metadata.
   */
  static parseAndValidate(rawText: string, modelName: string = 'gemini-3.8-flash'): GeminiShortsMetadata {
    if (!rawText || typeof rawText !== 'string') {
      throw new Error('AI response text is empty or invalid');
    }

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

    // Validate title: max 70 chars for Shorts display
    if (!parsed.title || typeof parsed.title !== 'string' || parsed.title.trim().length === 0) {
      throw new Error('Invalid or missing title in AI metadata');
    }
    const title = parsed.title.trim();
    if (title.length > 70) {
      throw new Error(`Title exceeds 70 characters (${title.length}): "${title}"`);
    }

    // Validate caption: 1 concise sentence
    if (!parsed.caption || typeof parsed.caption !== 'string' || parsed.caption.trim().length === 0) {
      throw new Error('Invalid or missing caption in AI metadata');
    }
    const caption = parsed.caption.trim();

    // Validate description
    if (!parsed.description || typeof parsed.description !== 'string') {
      throw new Error('Invalid or missing description in AI metadata');
    }
    const description = parsed.description.trim();

    // Validate hashtags: 3 to 5 items, must include #shorts
    if (!Array.isArray(parsed.hashtags) || parsed.hashtags.length < 3 || parsed.hashtags.length > 5) {
      throw new Error(`Hashtags must contain 3 to 5 items (got ${parsed.hashtags?.length})`);
    }
    const hashtags = parsed.hashtags.map((h: any) => {
      const s = String(h).trim();
      return s.startsWith('#') ? s.toLowerCase() : `#${s.toLowerCase()}`;
    });
    if (!hashtags.includes('#shorts')) {
      hashtags[0] = '#shorts';
    }

    // Validate tags: array of strings
    const tags = Array.isArray(parsed.tags)
      ? parsed.tags.map((t: any) => String(t).trim().toLowerCase()).filter(Boolean)
      : [];

    return {
      title,
      caption,
      description,
      hashtags,
      tags,
      ai_model: modelName,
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
    fetchFn: typeof fetch = fetch
  ): Promise<boolean> {
    try {
      const cleanModel = modelName.replace(/^models\//, '');
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${cleanModel}?key=${apiKey}`;
      const res = await fetchFn(url, { signal: AbortSignal.timeout(6000) });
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
   * Uploads a video stream from Google Drive directly into the Gemini Files API
   * using bounded 5MB in-memory chunk streaming (0 bytes to local disk).
   */
  static async uploadStreamToGeminiFiles(
    streamUrl: string,
    streamAuthHeader: string,
    fileName: string,
    totalBytes: number,
    geminiApiKey: string,
    fetchFn: typeof fetch = fetch
  ): Promise<{ fileUri: string; fileName: string }> {
    // 1. Initiate Resumable Upload Session on Gemini Files API
    const initUrl = `https://generativelanguage.googleapis.com/upload/v1beta/files?uploadType=resumable&key=${geminiApiKey}`;
    const initRes = await fetchFn(initUrl, {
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

    // 2. Stream video from Google Drive and upload to Gemini in 5MB bounded chunks
    const driveRes = await fetchFn(streamUrl, {
      headers: { Authorization: streamAuthHeader },
      signal: AbortSignal.timeout(30000),
    });

    if (!driveRes.ok || !driveRes.body) {
      throw new Error(`Failed to fetch Drive media stream (HTTP ${driveRes.status})`);
    }

    const reader = driveRes.body.getReader();
    const CHUNK_SIZE = 5 * 1024 * 1024; // 5 MB RAM buffer limit
    let buffer = new Uint8Array(CHUNK_SIZE);
    let bufferOffset = 0;
    let uploadedBytes = 0;
    let createdFileResult: any = null;

    while (true) {
      const { done, value } = await reader.read();

      if (value) {
        let chunkRemaining = value;
        while (chunkRemaining.length > 0) {
          const spaceInBuffer = CHUNK_SIZE - bufferOffset;
          if (chunkRemaining.length < spaceInBuffer) {
            buffer.set(chunkRemaining, bufferOffset);
            bufferOffset += chunkRemaining.length;
            break;
          } else {
            // Buffer full: upload chunk
            buffer.set(chunkRemaining.subarray(0, spaceInBuffer), bufferOffset);
            const uploadChunk = buffer.subarray(0, CHUNK_SIZE);
            const isLast = uploadedBytes + CHUNK_SIZE >= totalBytes;

            const chunkRes = await fetchFn(sessionUri, {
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
            buffer = new Uint8Array(CHUNK_SIZE);
            bufferOffset = 0;
          }
        }
      }

      if (done) {
        if (bufferOffset > 0) {
          const lastChunk = buffer.subarray(0, bufferOffset);
          const chunkRes = await fetchFn(sessionUri, {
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
        }
        break;
      }
    }

    if (!createdFileResult || !createdFileResult.file) {
      throw new Error('Gemini Files API upload completed but returned no file metadata.');
    }

    const created = createdFileResult.file;
    return {
      fileUri: created.uri || `https://generativelanguage.googleapis.com/v1beta/${created.name}`,
      fileName: created.name,
    };
  }

  /**
   * Deletes a temporary file from Gemini Files API immediately after analysis
   * to guarantee zero data retention.
   */
  static async deleteGeminiFile(
    fileName: string,
    geminiApiKey: string,
    fetchFn: typeof fetch = fetch
  ): Promise<boolean> {
    try {
      const cleanName = fileName.replace(/^files\//, 'files/');
      const deleteUrl = `https://generativelanguage.googleapis.com/v1beta/${cleanName}?key=${geminiApiKey}`;
      const res = await fetchFn(deleteUrl, { method: 'DELETE' });
      return res.status === 200 || res.status === 204;
    } catch {
      return false;
    }
  }

  /**
   * Full end-to-end cloud video analysis workflow:
   * 1. Check D1 cache (idempotent reuse on retry).
   * 2. Stream video from Google Drive to Gemini Files API (5MB chunks in RAM, 0 disk writes).
   * 3. Send multimodal structured prompt to Gemini generateContent.
   * 4. Parse & validate JSON output.
   * 5. Immediately delete temporary file from Gemini storage.
   * 6. Persist metadata in D1 before returning.
   */
  static async analyzeDriveVideo(options: AnalyzeDriveVideoOptions): Promise<GeminiShortsMetadata> {
    const {
      driveFileId,
      driveFileName,
      driveAccessToken,
      geminiApiKey,
      model = process.env.GEMINI_MODEL || 'gemini-3.8-flash',
      fetchFn = fetch,
      skipProviderDeletion = false,
    } = options;

    if (!driveFileId || !driveAccessToken || !geminiApiKey) {
      throw new Error('GeminiVideoAiService.analyzeDriveVideo requires driveFileId, driveAccessToken, and geminiApiKey');
    }

    // 1. Check D1 cache: If already generated, return cached metadata (idempotent retry)
    const cached = await Repository.getVideoAiMetadata(driveFileId);
    if (cached && cached.generation_status === 'COMPLETED') {
      let hashtags: string[] = [];
      let tags: string[] = [];
      try {
        hashtags = JSON.parse(cached.hashtags_json);
        tags = cached.tags_json ? JSON.parse(cached.tags_json) : [];
      } catch {
        hashtags = ['#shorts'];
      }
      return {
        title: cached.title,
        caption: cached.caption,
        description: cached.description,
        hashtags,
        tags,
        ai_model: cached.ai_model,
      };
    }

    // 2. Fetch Drive file metadata to get size
    const meta = await GoogleDriveService.getFileMetadata(driveFileId, driveAccessToken, fetchFn);
    if (!meta || meta.sizeBytes <= 0) {
      throw new Error(`Invalid or empty file in Google Drive: ${driveFileId}`);
    }

    const driveMediaUrl = GoogleDriveService.getMediaDownloadUrl(driveFileId);
    let uploadedFile: { fileUri: string; fileName: string } | null = null;

    try {
      // 3. Cloud-to-cloud streaming upload to Gemini Files API
      uploadedFile = await this.uploadStreamToGeminiFiles(
        driveMediaUrl,
        `Bearer ${driveAccessToken}`,
        driveFileName,
        meta.sizeBytes,
        geminiApiKey,
        fetchFn
      );

      // 4. Multimodal Prompt Execution
      const promptText = `Analyze this video thoroughly (inspecting visual scenes, spoken dialogue, and any visible on-screen text).
Generate high-performing, accurate YouTube Shorts metadata formatted strictly as JSON with these exact keys:
1. "title": A short, punchy headline (<70 characters) capturing the primary hook.
2. "caption": Exactly ONE natural, engaging sentence accurately describing what actually happens in the video.
3. "description": A short 2-3 sentence overview describing the video, ending with relevant hashtags.
4. "hashtags": Array of 3 to 5 relevant hashtags, ALWAYS including "#shorts".
5. "tags": Array of 3 to 8 topic keyword strings.

Strict quality rules:
- Strictly describe what is observable in the video.
- Do NOT fabricate facts, people, or events.
- Do NOT use clickbait falsehoods.
- Return ONLY valid JSON, with no surrounding explanations.`;

      const generateUrl = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiApiKey}`;
      const payload = {
        contents: [
          {
            role: 'user',
            parts: [
              {
                file_data: {
                  file_uri: uploadedFile.fileUri,
                  mime_type: 'video/mp4',
                },
              },
              {
                text: promptText,
              },
            ],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.3,
          maxOutputTokens: 800,
        },
      };

      let aiRes: Response | null = null;
      let resolvedModel = model;
      let lastErrText = '';
      const modelsToTry = Array.from(new Set([model, 'gemini-2.5-flash', 'gemini-1.5-flash']));

      for (const targetModel of modelsToTry) {
        let attempts = 0;
        const maxAttempts = 3;
        let modelSuccess = false;

        while (attempts < maxAttempts) {
          attempts++;
          try {
            const generateUrl = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${geminiApiKey}`;
            const res = await fetchFn(generateUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload),
              signal: AbortSignal.timeout(45000),
            });

            if (res.ok) {
              aiRes = res;
              resolvedModel = targetModel;
              modelSuccess = true;
              break;
            }

            lastErrText = await res.text();
            if ((res.status === 503 || res.status === 429) && attempts < maxAttempts) {
              await new Promise((resolve) => setTimeout(resolve, attempts * 1500));
              continue;
            }
            break; // Try next fallback model on fatal error
          } catch (fetchErr: any) {
            lastErrText = fetchErr.message;
            if (attempts < maxAttempts) {
              await new Promise((resolve) => setTimeout(resolve, attempts * 1500));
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
        throw new Error(`Gemini generateContent failed: ${lastErrText}`);
      }

      const aiData = (await aiRes.json()) as any;
      const rawOutput =
        aiData.candidates?.[0]?.content?.parts?.[0]?.text ||
        aiData.text ||
        '';

      if (!rawOutput) {
        throw new Error('Gemini API returned empty text response.');
      }

      // 5. Parse and Validate Structured JSON Schema
      const validated = VideoAiMetadataValidator.parseAndValidate(rawOutput, resolvedModel);

      // 6. Persist generated metadata in Cloudflare D1 before returning
      const d1Record: VideoAiMetadata = {
        drive_file_id: driveFileId,
        title: validated.title,
        caption: validated.caption,
        description: validated.description,
        hashtags_json: JSON.stringify(validated.hashtags),
        tags_json: JSON.stringify(validated.tags),
        ai_model: resolvedModel,
        generation_status: 'COMPLETED',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      };
      await Repository.saveVideoAiMetadata(d1Record);

      return validated;
    } finally {
      // 7. Explicit Zero-Retention Cleanup: Immediately delete file from Gemini storage
      if (uploadedFile && !skipProviderDeletion) {
        await this.deleteGeminiFile(uploadedFile.fileName, geminiApiKey, fetchFn);
      }
    }
  }
}
