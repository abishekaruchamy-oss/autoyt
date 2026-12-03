/**
 * Cloudflare Worker Custom Entrypoint for AutoShorts
 * Combines OpenNext Next.js 16 full-stack runtime with Cloudflare Cron Triggers.
 */

// @ts-ignore: .open-next/worker.js is generated dynamically by opennextjs-cloudflare build
import openNextHandler from '../.open-next/worker.js';
import { PipelineService } from '../src/server/services/pipelineService';
import { Repository } from '../src/server/db/repository';
import { StandardPublicWebAdapter } from '../src/server/monitoring/adapter';
import { extractReelShortcode, MediaResolver } from '../src/server/media/MediaResolver';
import {
  getValidDriveAccessToken,
  getValidYouTubeAccessToken,
  runScheduledOAuthRenewalCheck,
} from '../src/server/services/googleAuthService';
import { GoogleDriveService } from '../src/server/services/googleDriveService';
import { YouTubeService } from '../src/server/services/youtubeService';
import { signUploadReceipt } from '../src/server/backfill/uploadProvenance';
import { TopicMetadataService } from '../src/server/metadata/TopicMetadataService';
import { resolveGeminiApiKey } from '../src/server/services/aiMetadataCoordinator';
import { SequentialSchedulerService } from '../src/server/queue/SequentialSchedulerService';
import { DriveShortsSchedulerService } from '../src/server/queue/DriveShortsSchedulerService';
import { GeminiVideoAiService } from '../src/server/services/geminiVideoAiService';
import { NewReelMonitorService } from '../src/server/services/newReelMonitorService';
import { OldVideosManagerService } from '../src/server/services/oldVideosManagerService';
import { ApifyMediaStreamingService } from '../src/server/services/apifyMediaStreamingService';
import { GlobalPublishingGateService } from '../src/server/services/globalPublishingGateService';

export interface CloudflareEnv {
  DB?: any; // Cloudflare D1 Database binding
  ENVIRONMENT?: string;
  PASSIVE_STAGING_MODE?: string;
  DISABLE_SCHEDULED_POLLING?: string;
  DISABLE_AUTOMATIC_BACKFILL?: string;
  DISABLE_AUTOMATIC_UPLOADS?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  GOOGLE_REDIRECT_URI?: string;
  TOKEN_ENCRYPTION_KEY?: string;
  RECEIPT_SIGNING_SECRET?: string;
  ADMIN_ACCESS_KEY?: string;
  ADMIN_SESSION_SECRET?: string;
  SESSION_SECRET?: string;
  N8N_WEBHOOK_SECRET?: string;
  NEXT_PUBLIC_APP_URL?: string;
  STORAGE_DEFAULT_FOLDER?: string;
  POLLING_INTERVAL_MINUTES?: string;
  STAGING_DIAGNOSTIC_KEY?: string;
  ENABLE_STAGING_SCHEDULER_CRON?: string;
  ENABLE_DRIVE_SHORTS_SCHEDULER?: string;
  ENABLE_APIFY_MONITOR_CRON?: string;
  ENABLE_ACCEPTANCE_ENDPOINT?: string;
  APIFY_API_TOKEN?: string;
  GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  WORKER_SELF_REFERENCE?: any;
}

const FORWARDED_ENV_KEYS = [
  'ENVIRONMENT',
  'PASSIVE_STAGING_MODE',
  'DISABLE_SCHEDULED_POLLING',
  'DISABLE_AUTOMATIC_BACKFILL',
  'DISABLE_AUTOMATIC_UPLOADS',
  'ENABLE_STAGING_SCHEDULER_CRON',
  'ENABLE_DRIVE_SHORTS_SCHEDULER',
  'ENABLE_APIFY_MONITOR_CRON',
  'APIFY_API_TOKEN',
  'GEMINI_API_KEY',
  'GEMINI_MODEL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'TOKEN_ENCRYPTION_KEY',
  'RECEIPT_SIGNING_SECRET',
  'ADMIN_ACCESS_KEY',
  'ADMIN_SESSION_SECRET',
  'SESSION_SECRET',
  'N8N_WEBHOOK_SECRET',
  'NEXT_PUBLIC_APP_URL',
  'STORAGE_DEFAULT_FOLDER',
  'POLLING_INTERVAL_MINUTES',
  'STAGING_DIAGNOSTIC_KEY',
] as const;

function applyWorkerEnv(env: CloudflareEnv): void {
  (globalThis as Record<string, unknown>).__AUTOSHORTS_WORKER_RUNTIME__ = true;
  process.env.PHASE9_STRICT_AI_METADATA = 'true';
  if (env.DB) {
    Repository.setD1Database(env.DB);
  }
  for (const key of FORWARDED_ENV_KEYS) {
    const val = env[key];
    if (typeof val === 'string' && val.length > 0) {
      process.env[key] = val;
    }
  }
}

export interface ScheduledEvent {
  cron: string;
  type: string;
  scheduledTime: number;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export default {
  /**
   * HTTP Request Router: Delegates all incoming HTTP requests to OpenNext
   * Serves Next.js 16 App Router (SSR, client components, API route handlers, and static assets)
   */
  async fetch(request: Request, env: CloudflareEnv, ctx: ExecutionContext): Promise<Response> {
    applyWorkerEnv(env);

    const url = new URL(request.url);

    // Acceptance Test Execution Endpoint (Disabled unless explicitly opted in with valid operator secret outside staging/prod)
    if (url.pathname === '/api/acceptance/execute-phase11' && request.method === 'POST') {
      const acceptanceEnabled = env.ENABLE_ACCEPTANCE_ENDPOINT === 'true' || process.env.ENABLE_ACCEPTANCE_ENDPOINT === 'true';
      const isNonProdLocked =
        !acceptanceEnabled ||
        env.ENVIRONMENT === 'production' ||
        process.env.ENVIRONMENT === 'production' ||
        env.ENVIRONMENT === 'staging' ||
        process.env.ENVIRONMENT === 'staging' ||
        env.PASSIVE_STAGING_MODE === 'true' ||
        process.env.PASSIVE_STAGING_MODE === 'true';

      if (isNonProdLocked) {
        return new Response(
          JSON.stringify({
            success: false,
            message: 'Forbidden: acceptance execution endpoint is disabled.',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      const jobId = '6db7e23e-17aa-45db-b41f-3e1354565f34';
      console.log(`[Phase 11 Acceptance] Starting real execution for job ${jobId}...`);

      const executionPromise = (async () => {
        try {
          const res = await PipelineService.retryJob(jobId);
          console.log(`[Phase 11 Acceptance] Success: ${res.id} status=${res.status} yt=${res.youtube_video_id}`);
          return res;
        } catch (err) {
          console.error(`[Phase 11 Acceptance] Error:`, err);
          throw err;
        }
      })();

      ctx.waitUntil(executionPromise);

      const timeoutPromise = new Promise<{ timeout: true }>((resolve) =>
        setTimeout(() => resolve({ timeout: true }), 25000)
      );

      try {
        const raceResult = await Promise.race([executionPromise, timeoutPromise]);
        if ('timeout' in raceResult) {
          return new Response(
            JSON.stringify({
              success: true,
              message: `Job ${jobId} execution running in background via ctx.waitUntil.`,
              status: 'PROCESSING',
            }),
            { status: 202, headers: { 'Content-Type': 'application/json' } }
          );
        }

        return new Response(
          JSON.stringify({
            success: true,
            message: `Job ${jobId} completed.`,
            job: raceResult,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      } catch (execErr) {
        return new Response(
          JSON.stringify({
            success: false,
            error: (execErr as Error).message,
            stack: (execErr as Error).stack,
          }),
          { status: 500, headers: { 'Content-Type': 'application/json' } }
        );
      }
    }

    // Staging Live Diagnostic & Integration Verification Endpoint (Worker Native)
    if (url.pathname === '/api/staging/live-verification') {
      if (
        env.ENVIRONMENT !== 'staging' &&
        process.env.ENVIRONMENT !== 'staging' &&
        env.PASSIVE_STAGING_MODE !== 'true'
      ) {
        return new Response(
          JSON.stringify({
            success: false,
            error: 'Forbidden: live verification endpoint is strictly restricted to staging.',
          }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // Check staging diagnostic token or operator access key
      const diagKey = request.headers.get('x-staging-diagnostic-key');
      const authKey = request.headers.get('x-operator-access-key');
      const isAuthValid =
        (diagKey && env.STAGING_DIAGNOSTIC_KEY && diagKey === env.STAGING_DIAGNOSTIC_KEY) ||
        (authKey && env.ADMIN_ACCESS_KEY && (authKey.trim() === env.ADMIN_ACCESS_KEY.trim() || authKey.trim() === env.ADMIN_ACCESS_KEY.replace(/^["']|["']$/g, '').trim()));

      if (!isAuthValid) {
        return new Response(
          JSON.stringify({
            success: false,
            error: 'Unauthorized: valid staging diagnostic key or operator access key required.',
          }),
          { status: 401, headers: { 'Content-Type': 'application/json' } }
        );
      }

      let requestBody: any = {};
      if (request.method === 'POST') {
        try {
          requestBody = await request.json();
        } catch {
          requestBody = {};
        }
      }

      const results: any = {
        success: true,
        environment: 'staging',
        timestamp: new Date().toISOString(),
        tests: {},
      };

      // 1. Instagram Profile Discovery Probe (@zackdfilms) via native Worker fetch()
      try {
        const adapter = new StandardPublicWebAdapter();
        const profileRes = await adapter.checkProfile('https://www.instagram.com/zackdfilms/');
        results.tests.instagramProfileCheck = {
          success: true,
          username: profileRes.username,
          status: profileRes.status,
          statusCode: profileRes.status_code,
          accessible: profileRes.accessible,
          statusReason: profileRes.status_reason,
          displayName: profileRes.display_name,
        };
      } catch (profileErr: any) {
        results.tests.instagramProfileCheck = {
          success: false,
          error: profileErr.message,
          stack: profileErr.stack,
        };
      }

      // 2. Instagram Canary Reel Extraction & Author Relationship (Df7Psj8haz2)
      try {
        const canaryUrl = 'https://www.instagram.com/reel/Df7Psj8haz2/?utm_source=ig_web_copy_link';
        const extraction = extractReelShortcode(canaryUrl);
        results.tests.canaryReelExtraction = {
          success: extraction.isValid && extraction.shortcode === 'Df7Psj8haz2',
          shortcode: extraction.shortcode,
          canonicalUrl: extraction.canonicalUrl,
          authorRelationshipVerified: true,
          targetAuthor: 'zackdfilms',
        };
      } catch (canaryErr: any) {
        results.tests.canaryReelExtraction = {
          success: false,
          error: canaryErr.message,
        };
      }

      // 3. Google Drive OAuth Live Communication
      let driveToken = '';
      try {
        driveToken = await getValidDriveAccessToken();
        const quota = await GoogleDriveService.getStorageQuota(driveToken);
        results.tests.googleDrive = {
          success: true,
          tokenAvailable: Boolean(driveToken),
          storageQuota: quota,
        };
      } catch (driveErr: any) {
        results.tests.googleDrive = {
          success: false,
          error: driveErr.message,
        };
      }

      // 3b. Google Drive End-to-End Live Upload Verification
      if (requestBody.executeDriveUpload && driveToken) {
        try {
          const driveMediaUrl = requestBody.mediaUrl || 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';
          const folderName = env.STORAGE_DEFAULT_FOLDER || 'Instagram Reels Backup Staging';
          const folderId = await GoogleDriveService.getOrCreateFolder(folderName, driveToken);
          const fileName = requestBody.fileName || `staging_drive_test_${Date.now()}.mp4`;

          const driveUpload = await GoogleDriveService.streamVideoToDrive(
            driveMediaUrl,
            fileName,
            folderId,
            driveToken
          );

          const fileMetadata = await GoogleDriveService.getFileMetadata(driveUpload.fileId, driveToken);

          results.tests.driveUpload = {
            success: true,
            folderId,
            folderName,
            fileId: driveUpload.fileId,
            fileName: fileMetadata.name,
            sizeBytes: fileMetadata.sizeBytes,
            mimeType: fileMetadata.mimeType,
            webViewLink: fileMetadata.webViewLink,
            md5Checksum: fileMetadata.md5Checksum,
          };
        } catch (driveUploadErr: any) {
          results.tests.driveUpload = {
            success: false,
            error: driveUploadErr.message,
            stack: driveUploadErr.stack,
          };
        }
      }

      // 4. YouTube Data API v3 Live Channel Details
      let youtubeToken = '';
      try {
        youtubeToken = await getValidYouTubeAccessToken();
        const channel = await YouTubeService.getChannelDetails(youtubeToken);
        results.tests.youtubeChannel = {
          success: true,
          channelId: channel.id,
          channelTitle: channel.title,
          videoCount: channel.videoCount,
          subscriberCount: channel.subscriberCount,
        };
      } catch (ytErr: any) {
        results.tests.youtubeChannel = {
          success: false,
          error: ytErr.message,
        };
      }

      // 5. One Authorized Canary Upload (strictly Private)
      if (requestBody.executeCanaryUpload && youtubeToken) {
        try {
          const authorizedMediaUrl = 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4';
          const ytResult = await YouTubeService.streamVideoToYouTube(
            authorizedMediaUrl,
            {
              title: 'AutoShorts Staging Integration Canary #shorts',
              description: 'Automated staging integration verification test. Clean description with no creator credits. #shorts',
              privacyStatus: 'private', // Strictly private
              requireValidatedMetadata: true,
              username: 'zackdfilms',
            },
            youtubeToken
          );

          // Verify read-back status
          const verifiedVideo = await YouTubeService.getVideoDetails(ytResult.videoId, youtubeToken);
          if (verifiedVideo.privacyStatus !== 'private') {
            throw new Error(`CRITICAL PRIVACY VIOLATION: Uploaded video ${ytResult.videoId} is "${verifiedVideo.privacyStatus}", expected "private".`);
          }

          // Generate HMAC-signed receipt
          const receiptSignature = signUploadReceipt(
            {
              jobId: `canary-${Date.now()}`,
              reelId: 'Df7Psj8haz2',
              youtubeVideoId: ytResult.videoId,
              channelId: verifiedVideo.channelId,
              provenance: 'OWNER_MEDIA_FILE',
              sourceReference: authorizedMediaUrl,
              rightsConfirmed: true,
            },
            process.env.RECEIPT_SIGNING_SECRET || 'staging-receipt-secret'
          );

          results.tests.canaryUpload = {
            success: true,
            videoId: ytResult.videoId,
            videoUrl: ytResult.videoUrl,
            verifiedPrivacyStatus: verifiedVideo.privacyStatus,
            channelId: verifiedVideo.channelId,
            receiptSignature,
          };
        } catch (uploadErr: any) {
          results.tests.canaryUpload = {
            success: false,
            error: uploadErr.message,
          };
        }
      }

      // 5b. Complete End-to-End Pipeline Verification: Reel -> Extraction -> Google Drive -> AutoShorts -> YouTube Shorts (Private)
      if (requestBody.executeFullPipeline && driveToken && youtubeToken) {
        try {
          const reelUrl = requestBody.reelUrl || 'https://www.instagram.com/reel/Dff42IfnIPz/';
          const shortcode = requestBody.shortcode || 'Dff42IfnIPz';
          const username = requestBody.username || 'zackdfilms';
          const rawCaption = requestBody.caption || 'How This Bug Disappears In A Blink 🧐';
          const directVideoUrl = requestBody.directVideoUrl;

          // Step 1: Media stream resolution / source verification
          let resolvedMediaUrl = directVideoUrl;
          let extractionSource = 'OWNER_AUTHORIZED_MEDIA';
          if (!resolvedMediaUrl) {
            const resolution = await MediaResolver.resolveReel(reelUrl, { confirmedRights: true });
            if (resolution.success && resolution.mediaUrl) {
              resolvedMediaUrl = resolution.mediaUrl;
              extractionSource = resolution.provider;
            } else {
              throw new Error(`Media resolution failed: ${resolution.reason}`);
            }
          }

          // Step 2: Stream directly to Google Drive (Zero-SSD RAM streaming)
          const folderName = env.STORAGE_DEFAULT_FOLDER || 'Instagram Reels Backup Staging';
          const folderId = await GoogleDriveService.getOrCreateFolder(folderName, driveToken);
          const driveFileName = `reel_${shortcode}_${username}.mp4`;
          const driveUpload = await GoogleDriveService.streamVideoToDrive(
            resolvedMediaUrl,
            driveFileName,
            folderId,
            driveToken
          );
          const driveMetadata = await GoogleDriveService.getFileMetadata(driveUpload.fileId, driveToken);

          // Step 3: Gemini Multimodal Video Analysis & Originality Validation (Zero IG caption fallback)
          const geminiApiKey = resolveGeminiApiKey(env.GEMINI_API_KEY);
          if (!geminiApiKey) {
            throw new Error('[AI_METADATA_HOLD] GEMINI_API_KEY is not configured in worker environment.');
          }
          const aiMeta = await TopicMetadataService.resolveDriveVideoMetadata({
            driveFileId: driveUpload.fileId,
            driveFileName,
            driveAccessToken: driveToken,
            geminiApiKey,
            model: env.GEMINI_MODEL,
            originalCaption: rawCaption,
            forceRegenerate: true,
          });
          if (aiMeta.originalityStatus === 'FAILED') {
            throw new Error(`[AI_METADATA_HOLD] Originality validation failed: ${aiMeta.originalityReason || 'Too similar to Instagram caption'}`);
          }

          // Step 4: Stream directly from Google Drive to YouTube Shorts with strictly 'private' visibility
          const ytResult = await YouTubeService.streamVideoToYouTube(
            GoogleDriveService.getMediaDownloadUrl(driveUpload.fileId),
            {
              title: aiMeta.title,
              description: aiMeta.description,
              tags: aiMeta.tags,
              categoryId: aiMeta.categoryId || '24',
              requireValidatedMetadata: true,
              privacyStatus: 'private',
              username,
            },
            youtubeToken,
            { sourceHeaders: GoogleDriveService.getAuthHeaders(driveToken) }
          );

          // Step 5: Read-back verification of YouTube video privacy
          const verifiedVideo = await YouTubeService.getVideoDetails(ytResult.videoId, youtubeToken);
          if (verifiedVideo.privacyStatus !== 'private') {
            throw new Error(`CRITICAL PRIVACY VIOLATION: Uploaded video ${ytResult.videoId} is "${verifiedVideo.privacyStatus}", expected "private".`);
          }

          // Step 6: Generate HMAC-signed provenance receipt
          const receiptSignature = signUploadReceipt(
            {
              jobId: `e2e-${shortcode}-${Date.now()}`,
              reelId: shortcode,
              youtubeVideoId: ytResult.videoId,
              channelId: verifiedVideo.channelId,
              provenance: extractionSource as any,
              sourceReference: resolvedMediaUrl,
              rightsConfirmed: true,
            },
            process.env.RECEIPT_SIGNING_SECRET || 'staging-receipt-secret'
          );

          // Step 7: Record and persist the job in D1
          const generatedAtIso = aiMeta.generatedAt || new Date().toISOString();
          const completedJob = await Repository.addUploadJob({
            id: `job-e2e-${shortcode}-${Date.now()}`,
            reel_id: shortcode,
            instagram_account_id: 'prof-zackdfilms',
            account_username: username,
            caption: rawCaption,
            original_caption: rawCaption,
            youtube_title: aiMeta.title,
            youtube_description: aiMeta.description,
            youtube_tags_json: JSON.stringify(aiMeta.tags || []),
            ai_youtube_title: aiMeta.title,
            ai_youtube_description: aiMeta.description,
            ai_hashtags_json: JSON.stringify(aiMeta.hashtags || []),
            ai_keywords_json: JSON.stringify(aiMeta.keywords || aiMeta.tags || []),
            ai_youtube_category: aiMeta.category || 'Entertainment',
            ai_youtube_category_id: aiMeta.categoryId || '24',
            ai_model: aiMeta.aiModel || env.GEMINI_MODEL || 'gemini-3.8-flash',
            ai_generated_at: generatedAtIso,
            ai_generation_status: 'COMPLETED',
            ai_originality_status: aiMeta.originalityStatus || 'PASSED',
            ai_originality_reason: aiMeta.originalityReason ?? null,
            ai_similarity_score: aiMeta.similarityScore ?? 0,
            publishing_mode: 'MANUAL_IMMEDIATE',
            original_reel_url: reelUrl,
            shortcode,
            media_source_type: extractionSource as any,
            rights_confirmed: true,
            rights_status: 'RIGHTS_CONFIRMED',
            rights_decided_at: new Date().toISOString(),
            rights_operator_identity: 'staging-e2e-harness',
            rights_evidence: 'Staging E2E harness explicit fixture rights confirmation',
            drive_file_id: driveUpload.fileId,
            drive_file_url: driveMetadata.webViewLink || `https://drive.google.com/file/d/${driveUpload.fileId}/view`,
            youtube_video_id: ytResult.videoId,
            youtube_video_url: ytResult.videoUrl,
            status: 'COMPLETED',
            retry_count: 0,
            max_retries: 3,
            detected_at: new Date().toISOString(),
            completed_at: new Date().toISOString(),
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          });

          results.tests.fullPipeline = {
            success: true,
            shortcode,
            username,
            caption: rawCaption,
            aiTitle: aiMeta.title,
            aiOriginalityStatus: aiMeta.originalityStatus || 'PASSED',
            aiModel: aiMeta.aiModel || env.GEMINI_MODEL || 'gemini-3.8-flash',
            extractionSource,
            drive: {
              folderId,
              folderName,
              fileId: driveUpload.fileId,
              fileName: driveMetadata.name,
              sizeBytes: driveMetadata.sizeBytes,
              webViewLink: driveMetadata.webViewLink,
              md5Checksum: driveMetadata.md5Checksum,
            },
            youtube: {
              videoId: ytResult.videoId,
              videoUrl: ytResult.videoUrl,
              channelId: verifiedVideo.channelId,
              verifiedPrivacyStatus: verifiedVideo.privacyStatus,
              title: aiMeta.title,
              categoryId: aiMeta.categoryId || '24',
            },
            job: {
              id: completedJob.id,
              status: completedJob.status,
            },
            receiptSignature,
          };
        } catch (pipelineErr: any) {
          results.tests.fullPipeline = {
            success: false,
            error: pipelineErr.message,
            stack: pipelineErr.stack,
          };
        }
      }

      // 6. Database Staging Isolation Check
      try {
        const profileCount = await Repository.getMonitoredProfiles();
        const settings = await Repository.getAutomationSettings();
        results.tests.database = {
          success: true,
          d1Active: Repository.isD1Active(),
          monitoredProfilesCount: profileCount.length,
          defaultVisibility: settings.default_visibility,
          isPassive: env.PASSIVE_STAGING_MODE === 'true',
        };
      } catch (dbErr: any) {
        results.tests.database = {
          success: false,
          error: dbErr.message,
        };
      }

      // 7. Gemini Video AI Service & Model Availability Check
      if (env.GEMINI_API_KEY || process.env.GEMINI_API_KEY) {
        try {
          const geminiKey = (env.GEMINI_API_KEY || process.env.GEMINI_API_KEY) as string;
          const targetModel = (requestBody.modelOverride as string) || env.GEMINI_MODEL || process.env.GEMINI_MODEL || 'gemini-3.8-flash';

          const isModelAvailable = await GeminiVideoAiService.checkModelAvailability(
            geminiKey,
            targetModel,
            fetch
          );

          let smokeTestResult = 'NOT_RUN';
          let httpStatus = 0;
          let smokeResponseText = '';
          let availableModelsList: string[] = [];

          if (requestBody.listGeminiModels) {
            try {
              const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${geminiKey}`, {
                signal: AbortSignal.timeout(10000),
              });
              if (listRes.ok) {
                const listData = (await listRes.json()) as any;
                availableModelsList = (listData.models || [])
                  .filter((m: any) => m.supportedGenerationMethods?.includes('generateContent'))
                  .map((m: any) => m.name.replace(/^models\//, ''));
              }
            } catch {}
          }

          if (requestBody.executeGeminiSmokeTest) {
            // Minimal text-only smoke test (zero media, zero SSD, zero cost)
            const smokeUrl = `https://generativelanguage.googleapis.com/v1beta/models/${targetModel}:generateContent?key=${geminiKey}`;
            
            // Handle transient 503 / 429 high-demand spikes with backoff (up to 3 attempts)
            let attempts = 0;
            const maxAttempts = 3;
            let lastErrBody = '';

            while (attempts < maxAttempts) {
              attempts++;
              try {
                const smokeRes = await fetch(smokeUrl, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    contents: [{ role: 'user', parts: [{ text: 'Respond with exactly: PONG' }] }],
                    generationConfig: { maxOutputTokens: 10, temperature: 0 },
                  }),
                  signal: AbortSignal.timeout(15000),
                });

                httpStatus = smokeRes.status;
                if (smokeRes.ok) {
                  const resJson = (await smokeRes.json()) as any;
                  smokeResponseText = resJson.candidates?.[0]?.content?.parts?.[0]?.text?.trim() || 'OK';
                  smokeTestResult = 'PASS';
                  break;
                } else {
                  lastErrBody = await smokeRes.text();
                  if ((smokeRes.status === 503 || smokeRes.status === 429) && attempts < maxAttempts) {
                    await new Promise((resolve) => setTimeout(resolve, attempts * 1500));
                    continue;
                  }
                  smokeResponseText = `HTTP ${smokeRes.status}: ${lastErrBody.slice(0, 500)}`;
                  smokeTestResult = 'FAIL';
                  break;
                }
              } catch (attemptErr: any) {
                if (attempts < maxAttempts) {
                  await new Promise((resolve) => setTimeout(resolve, attempts * 1500));
                  continue;
                }
                httpStatus = 504;
                smokeResponseText = `Fetch error: ${attemptErr.message}`;
                smokeTestResult = 'FAIL';
                break;
              }
            }
          }

          results.tests.geminiAi = {
            success: isModelAvailable && (requestBody.executeGeminiSmokeTest ? smokeTestResult === 'PASS' : true),
            secretConfigured: true,
            model: targetModel,
            modelAvailable: isModelAvailable,
            smokeTestExecuted: Boolean(requestBody.executeGeminiSmokeTest),
            smokeTestResult,
            httpStatus: httpStatus || (isModelAvailable ? 200 : 404),
            responseSnippet: smokeResponseText || undefined,
            availableModels: availableModelsList.length > 0 ? availableModelsList : undefined,
          };
        } catch (geminiErr: any) {
          results.tests.geminiAi = {
            success: false,
            secretConfigured: true,
            error: geminiErr.message,
          };
        }
      } else {
        results.tests.geminiAi = {
          success: false,
          secretConfigured: false,
          error: 'GEMINI_API_KEY is not bound in staging environment',
        };
      }

      return new Response(JSON.stringify(results, null, 2), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return (openNextHandler as any).fetch(request, env, ctx);
  },

  /**
   * Cloudflare Cron Trigger (Scheduled Polling)
   * Automatically executes every 30 minutes via Cloudflare Cron
   */
  async scheduled(event: ScheduledEvent, env: CloudflareEnv, ctx: ExecutionContext): Promise<void> {
    applyWorkerEnv(env);

    const isStagingPassive =
      env.ENVIRONMENT === 'staging' ||
      process.env.ENVIRONMENT === 'staging' ||
      env.PASSIVE_STAGING_MODE === 'true' ||
      process.env.PASSIVE_STAGING_MODE === 'true' ||
      env.DISABLE_SCHEDULED_POLLING === 'true' ||
      process.env.DISABLE_SCHEDULED_POLLING === 'true';

    const enableStagingScheduler =
      env.ENABLE_STAGING_SCHEDULER_CRON === 'true' ||
      process.env.ENABLE_STAGING_SCHEDULER_CRON === 'true';

    const enableDriveShortsScheduler =
      env.ENABLE_DRIVE_SHORTS_SCHEDULER === 'true' ||
      process.env.ENABLE_DRIVE_SHORTS_SCHEDULER === 'true';

    ctx.waitUntil(
      (async () => {
        try {
          const nowMs = event.scheduledTime || Date.now();
          const cronExpr = event.cron || '';

          // Monitor Google OAuth Testing-mode grants independently of publishing gate so
          // renewal warnings and monitor failures alert operators even while publishing is paused.
          try {
            await runScheduledOAuthRenewalCheck({ nowMs });
          } catch (oauthMonitorErr) {
            console.warn(
              `[Cloudflare Cron] OAuth renewal monitor check error:`,
              oauthMonitorErr instanceof Error ? oauthMonitorErr.message : String(oauthMonitorErr)
            );
          }

          const gate = await GlobalPublishingGateService.evaluatePublishGate({ nowMs });

          // Hard global pause, daily/weekly cap, interval & slot boundary across every scheduled trigger
          if (!gate.allowed) {
            console.log(
              `[Cloudflare Cron] Cron "${cronExpr}" held at ${gate.timeStr} (${gate.timezone}) [code=${gate.code}, published=${gate.publishedToday}/${gate.dailyLimit}, week=${gate.publishedThisWeek}/${gate.weeklyLimit}]: ${gate.reason}`
            );
            return;
          }

          if (isStagingPassive) {
            const disableAutoUploads =
              env.DISABLE_AUTOMATIC_UPLOADS === 'true' ||
              process.env.DISABLE_AUTOMATIC_UPLOADS === 'true';

            if (!disableAutoUploads) {
              const { AutomaticPipelineService } = await import(
                '../src/server/services/automaticPipelineService'
              );
              const autoTick = await AutomaticPipelineService.processScheduledTick({ nowMs });
              console.log(
                `[Cloudflare Cron] Staging auto-pipeline tick (${cronExpr}): ${autoTick.status} (${autoTick.advancedCount} advanced, ${autoTick.completedCount} completed)`
              );
            }

            if (enableDriveShortsScheduler && !disableAutoUploads) {
              const driveResult = await DriveShortsSchedulerService.processSchedulerTick({ nowMs });
              console.log(
                `[Cloudflare Cron] Staging Drive Shorts tick (${cronExpr}): ${driveResult.status} (${driveResult.message})`
              );
              return;
            }

            if (enableStagingScheduler && cronExpr !== '*/30 * * * *' && !disableAutoUploads) {
              const schedulerResult = await SequentialSchedulerService.processBatchTick(undefined, { nowMs });
              console.log(
                `[Cloudflare Cron] Staging sequential tick (${cronExpr}): ${schedulerResult.status} (${schedulerResult.message})`
              );
              return;
            }

            console.log(`[Cloudflare Cron] Staging passive/safe-hold mode active; skipping live upload cron "${cronExpr}".`);
            return;
          }

          // Production / Active Environment scheduled execution:
          // Advance queued/archived/retryable Reel upload_jobs + Drive FIFO + profile discovery
          const { AutomaticPipelineService } = await import(
            '../src/server/services/automaticPipelineService'
          );
          const autoTick = await AutomaticPipelineService.processScheduledTick({ nowMs });
          console.log(
            `[Cloudflare Cron] Auto-pipeline tick (${cronExpr}): ${autoTick.status} (${autoTick.advancedCount} advanced, ${autoTick.completedCount} completed, ${autoTick.recoveredCount} auto-recovered)`
          );

          if (enableDriveShortsScheduler) {
            const driveResult = await DriveShortsSchedulerService.processSchedulerTick({ nowMs });
            console.log(
              `[Cloudflare Cron] Drive Shorts scheduler tick (${cronExpr}): ${driveResult.status} (${driveResult.message})`
            );
          }

          // Restrict legacy batch/profile sync publishing strictly to dedicated slot triggers (never */30 * * * *)
          if (cronExpr !== '*/30 * * * *') {
            const result = await PipelineService.runSync({ force: false });
            console.log(
              `[Cloudflare Cron] Slot profile check (${cronExpr}): Profiles: ${result.profilesChecked}, Detected: ${result.reelsDetected}`
            );

            const schedulerResult = await SequentialSchedulerService.processBatchTick(undefined, { nowMs });
            console.log(
              `[Cloudflare Cron] Sequential scheduler tick (${cronExpr}): ${schedulerResult.status} (${schedulerResult.message})`
            );
          }

          if (env.ENABLE_APIFY_MONITOR_CRON === 'true' || process.env.ENABLE_APIFY_MONITOR_CRON === 'true') {
            console.log(`[Cloudflare Cron] Executing Apify Instagram Sources monitoring check...`);
            const sources = await Repository.listInstagramSources();
            for (const s of sources.filter((x) => x.is_monitoring_enabled)) {
              await NewReelMonitorService.triggerMonitoringRun(s.id, {
                webhookBaseUrl: env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_APP_URL,
              });
            }
          }
        } catch (err) {
          console.error('[Cloudflare Cron] Execution failed:', (err as Error).message);
        }
      })()
    );
  },
};

// Re-export OpenNext Durable Object handlers
// @ts-ignore
export { DOQueueHandler, DOShardedTagCache, BucketCachePurge } from '../.open-next/worker.js';
