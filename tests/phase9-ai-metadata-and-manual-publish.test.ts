/**
 * tests/phase9-ai-metadata-and-manual-publish.test.ts
 *
 * Phase 9 End-to-End Verification Suite covering Scenarios 1–12:
 *  1. Gemini successfully generates original metadata (<=100 char title, description, 3-5 hashtags, keywords, category).
 *  2. Originality validation detects verbatim copy, Instagram hashtag copying, & simple synonym swaps.
 *  3. Regeneration produces valid original metadata via API & service.
 *  4. Gemini failure or persistent originality failure holds the Reel cleanly (ZERO IG caption fallback).
 *  5. Scheduled publishing uses validated generated metadata cleanly.
 *  6. Manual Publish Now initiates publishing immediately outside scheduled slots.
 *  7. Manual publishing works while automated publishing schedule is PAUSED.
 *  8. Manual publishing does NOT activate, disable, or modify automated schedule/automation settings.
 *  9. Concurrent / repeated clicks cannot create duplicate YouTube uploads.
 * 10. Failed manual publishing reuses validated metadata cleanly and retries safely without duplicates.
 * 11. Upload History (/api/uploads) & Dashboard (/api/dashboard) expose metadata & publishing_mode.
 * 12. Google Drive archival and zero-local-SSD requirements remain intact.
 */

import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NextRequest } from 'next/server';
import { createSqliteD1Adapter } from '../src/server/db/d1Client';
import { Repository } from '../src/server/db/repository';
import { PipelineService } from '../src/server/services/pipelineService';
import { AiMetadataCoordinator } from '../src/server/services/aiMetadataCoordinator';
import { GeminiVideoAiService } from '../src/server/services/geminiVideoAiService';
import { MetadataOriginalityValidator } from '../src/server/metadata/originalityValidator';
import { YouTubeService } from '../src/server/services/youtubeService';
import { encryptToken } from '../src/lib/crypto';
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
  CSRF_COOKIE_NAME,
  CSRF_HEADER_NAME,
} from '../src/lib/auth';
import * as regenerateRoute from '../src/app/api/uploads/[id]/metadata/regenerate/route';
import * as publishNowRoute from '../src/app/api/uploads/[id]/publish-now/route';
import * as manualAuthRoute from '../src/app/api/publishing/manual-authorization/route';
import * as automationRoute from '../src/app/api/automation/route';
import * as uploadsRoute from '../src/app/api/uploads/route';
import * as dashboardRoute from '../src/app/api/dashboard/route';

function istMs(istDateStr: string, istTimeStr: string): number {
  const [y, m, d] = istDateStr.split('-').map(Number);
  const [hh, mm] = istTimeStr.split(':').map(Number);
  return Date.UTC(y, m - 1, d, hh, mm, 0, 0) - (5 * 60 + 30) * 60 * 1000;
}

function setupPhase9D1() {
  const rawDb = new DatabaseSync(':memory:');
  const baseSchema = fs.readFileSync(path.join(__dirname, '..', 'db', 'd1-schema.sql'), 'utf8');
  const mig15 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0015_configurable_publishing_and_global_registry.sql'),
    'utf8'
  );
  const mig16 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0016_enforce_backfill_daily_limit_2.sql'),
    'utf8'
  );
  const mig17 = fs.readFileSync(
    path.join(__dirname, '..', 'db', 'migrations', '0017_global_quota_reservations_and_receipts.sql'),
    'utf8'
  );
  rawDb.exec(baseSchema);
  rawDb.exec(mig15);
  rawDb.exec(mig16);
  rawDb.exec(mig17);
  return { rawDb, d1: createSqliteD1Adapter(rawDb) };
}

function makeAuthedReq(method: 'GET' | 'POST', url: string, body?: Record<string, unknown>): NextRequest {
  process.env.ADMIN_ACCESS_KEY = process.env.ADMIN_ACCESS_KEY || 'phase9-test-admin-key-2026';
  process.env.ADMIN_SESSION_SECRET =
    process.env.ADMIN_SESSION_SECRET || 'phase9-test-session-secret-32bytes';
  const session = createSessionToken();
  return new NextRequest(url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(session.token)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(session.payload.csrf)}`,
      [CSRF_HEADER_NAME]: session.payload.csrf,
      Origin: new URL(url).origin,
      'Sec-Fetch-Site': 'same-origin',
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function seedCredentialsAndRights() {
  await Repository.saveRightsDeclaration({
    operatorIdentity: 'phase9-test-operator',
    policyVersion: '1.0.0',
    status: 'ACTIVE',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'drive',
    encryptedAccessToken: encryptToken('phase9_drive_token'),
    encryptedRefreshToken: encryptToken('phase9_drive_refresh'),
    expiresAt: Date.now() + 3600_000,
    email: 'drive-phase9@example.com',
    scope: 'https://www.googleapis.com/auth/drive.file',
  });
  await Repository.saveGoogleServiceCredentials({
    service: 'youtube',
    encryptedAccessToken: encryptToken('phase9_yt_token'),
    encryptedRefreshToken: encryptToken('phase9_yt_refresh'),
    expiresAt: Date.now() + 3600_000,
    email: 'yt-phase9@example.com',
    channelId: 'UC_PHASE9_STAGING',
    channelTitle: 'Tfilm Staging',
    scope: 'https://www.googleapis.com/auth/youtube.upload',
  });
}

async function runPhase9Tests() {
  console.log('================================================================');
  console.log('AUTOSHORTS PHASE 9 — AI METADATA & MANUAL PUBLISH NOW TEST SUITE');
  console.log('================================================================\n');

  const origEnv = process.env.ENVIRONMENT;
  const origPassive = process.env.PASSIVE_STAGING_MODE;
  const origNodeEnv = process.env.NODE_ENV;
  const origGeminiKey = process.env.GEMINI_API_KEY;
  const origStrictAi = process.env.PHASE9_STRICT_AI_METADATA;
  const origFetch = globalThis.fetch;

  const rootFilesBefore = fs.readdirSync(process.cwd()).length;

  try {
    process.env.ENVIRONMENT = 'staging';
    delete process.env.PASSIVE_STAGING_MODE;
    delete process.env.DISABLE_AUTOMATIC_UPLOADS;
    process.env.NODE_ENV = 'test';
    process.env.GEMINI_API_KEY = 'mock_phase9_gemini_key';
    process.env.PHASE9_STRICT_AI_METADATA = 'true';

    // Valid progressive MP4 stub header + moov with both vide & soun tracks (matches mp4Inspector)
    const validMp4Stub = Buffer.concat([
      Buffer.from('000000186674797069736f6d0000000169736f6d6d703431', 'hex'),
      Buffer.from('moov....trak....vide....trak....soun....mdat', 'ascii'),
    ]);

    // -----------------------------------------------------------------------
    // SCENARIO 2: Originality Validation Units (Verbatim, Hashtags, Synonyms)
    // -----------------------------------------------------------------------
    console.log('[Scenario 2] Originality validator checks...');
    const igSample =
      'Orangutan Nearly Drowns Getting Food in River! #orangutan #junglerescue #wildlife';

    const copyTitleCheck = MetadataOriginalityValidator.validate({
      originalCaption: igSample,
      title: 'Orangutan Nearly Drowns Getting Food in River',
      description: 'An intense wildlife moment in the river basin.\n\n#Shorts #Animals #Nature',
      hashtags: ['#Shorts', '#Animals', '#Nature'],
    });
    assert.strictEqual(copyTitleCheck.passed, false, 'Verbatim title copy must fail originality');

    const synonymSwapCheck = MetadataOriginalityValidator.validate({
      originalCaption: igSample,
      title: 'Orangutan Almost Sinks Fetching Meal in River',
      description: 'Wild primate struggles near deep water.\n\n#Shorts #Animals #Primate',
      hashtags: ['#Shorts', '#Animals', '#Primate'],
    });
    assert.strictEqual(
      synonymSwapCheck.passed,
      false,
      'Simple synonym replacement must fail originality'
    );

    const copiedTagCheck = MetadataOriginalityValidator.validate({
      originalCaption: igSample,
      title: 'Quick Swimming Instinct Saves Forest Primate',
      description: 'Captured on camera: rapid reaction near a riverbank current.\n\n#Shorts #junglerescue #Primate',
      hashtags: ['#Shorts', '#junglerescue', '#Primate'],
    });
    assert.strictEqual(
      copiedTagCheck.passed,
      false,
      'Copying distinctive Instagram hashtag must fail originality'
    );

    const originalPassCheck = MetadataOriginalityValidator.validate({
      originalCaption: igSample,
      title: 'How Forest Apes React Around Sudden River Currents',
      description:
        'A close-up clip captures a primate testing deep river water before climbing swiftly back toward shore.\n\n#Shorts #PrimateBehavior #WildEncounters',
      hashtags: ['#Shorts', '#PrimateBehavior', '#WildEncounters'],
      keywords: ['primate behavior', 'wild encounters', 'river survival', 'forest wildlife'],
    });
    assert.strictEqual(
      originalPassCheck.passed,
      true,
      `Original metadata must pass (reasons: ${originalPassCheck.reasons.join('; ')})`
    );

    const shortHookGenuineCheck = MetadataOriginalityValidator.validate({
      originalCaption: 'How This Bug Disappears In A Blink! #nature #insects #camouflage',
      title: 'How Forest Stick Insects Blend Perfectly Into Tree Bark',
      description:
        'Macro footage shows how a tree-dwelling insect aligns its speckled wings with mossy bark and vanishes rapidly from view.\n\n#Shorts #Entomology #WildCamouflage',
      hashtags: ['#Shorts', '#Entomology', '#WildCamouflage'],
      keywords: ['stick insect', 'entomology', 'wildlife mimicry', 'forest insects'],
    });
    assert.strictEqual(
      shortHookGenuineCheck.passed,
      true,
      `Genuine rich metadata for short IG hook must pass (reasons: ${shortHookGenuineCheck.reasons.join('; ')})`
    );

    const shortHookSynonymTrap = MetadataOriginalityValidator.validate({
      originalCaption: 'How This Bug Disappears In A Blink! #nature #insects #camouflage',
      title: 'Insect Vanishes Instantly',
      description: 'Wild animal hides.\n\n#Shorts #Biology #Macro',
      hashtags: ['#Shorts', '#Biology', '#Macro'],
    });
    assert.strictEqual(shortHookSynonymTrap.passed, false, 'Short direct synonym-swap title must still fail');
    console.log('  ✓ PASS: Verbatim, synonym-swap, and Instagram hashtag copy blocked cleanly.');

    // -----------------------------------------------------------------------
    // SCENARIOS 1 & 3: Gemini Generation + Auto-Regen on Copy + DB Storage
    // -----------------------------------------------------------------------
    console.log('[Scenarios 1 & 3] Gemini generation, auto-regeneration on similarity, and D1 persistence...');
    const db1 = setupPhase9D1();
    Repository.resetDemo();
    Repository.setD1Database(db1.d1);
    await seedCredentialsAndRights();

    let geminiGenerateCalls = 0;
    let geminiDeleteCalls = 0;
    let returnCopiedFirst = true;

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const urlStr = String(url);
      const method = (init?.method || 'GET').toUpperCase();

      if (urlStr.includes('drive/v3/files/drv_ai_001?alt=media')) {
        return new Response(method === 'HEAD' ? null : validMp4Stub, {
          status: 200,
          headers: {
            'content-type': 'video/mp4',
            'content-length': String(validMp4Stub.byteLength),
          },
        });
      }
      if (urlStr.includes('drive/v3/files/drv_ai_001')) {
        return new Response(
          JSON.stringify({
            id: 'drv_ai_001',
            name: 'reel_Phase9Ai01.mp4',
            size: String(validMp4Stub.byteLength),
            mimeType: 'video/mp4',
            trashed: false,
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, {
          status: 200,
          headers: { 'X-Goog-Upload-URL': 'https://gemini.upload.mock/sess_1' },
        });
      }
      if (urlStr === 'https://gemini.upload.mock/sess_1') {
        return new Response(
          JSON.stringify({
            file: {
              name: 'files/gem_phase9_1',
              uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_phase9_1',
              state: 'PROCESSING',
            },
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('generativelanguage.googleapis.com/v1beta/files/gem_phase9_1') && method === 'GET') {
        return new Response(JSON.stringify({ state: 'ACTIVE' }), { status: 200 });
      }
      if (urlStr.includes('generativelanguage.googleapis.com/v1beta/files/gem_phase9_1') && method === 'DELETE') {
        geminiDeleteCalls++;
        return new Response(null, { status: 204 });
      }
      if (urlStr.includes(':generateContent')) {
        geminiGenerateCalls++;
        // First response intentionally mimics IG synonym swap; second succeeds cleanly!
        const candidateJson =
          returnCopiedFirst && geminiGenerateCalls === 1
            ? {
                title: 'Orangutan Almost Sinks Fetching Meal in River',
                caption: 'An orangutan nearly submerges getting food.',
                description: 'Almost drowns while grabbing food in water. #Shorts #junglerescue #animals',
                hashtags: ['#Shorts', '#junglerescue', '#animals'],
                keywords: ['orangutan', 'river'],
                category: 'Pets & Animals',
              }
            : {
                title:
                  geminiGenerateCalls > 2
                    ? 'Regenerated Spotlight: Rapid Shore Escape After Testing Deep Water'
                    : 'Inside a Primate’s Split-Second Retreat From Deep Water',
                caption: 'Video shows a primate stepping into deep water before quickly climbing back ashore.',
                description:
                  'Watch the close-range visual breakdown as swift instincts kick in along a muddy riverbank.\n\n#Shorts #PrimateInstincts #WaterSurvival #NatureClip',
                hashtags: ['#Shorts', '#PrimateInstincts', '#WaterSurvival', '#NatureClip'],
                keywords: ['primate instincts', 'water survival', 'riverbank moment', 'short clip'],
                category: 'Pets & Animals',
              };
        return new Response(
          JSON.stringify({
            candidates: [{ content: { parts: [{ text: JSON.stringify(candidateJson) }] } }],
          }),
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const job1 = await Repository.addUploadJob({
      reel_id: 'reel_Phase9Ai01',
      shortcode: 'Phase9Ai01',
      account_username: 'zackdfilms',
      caption: igSample,
      original_reel_url: 'https://www.instagram.com/reel/Phase9Ai01/',
      drive_file_id: 'drv_ai_001',
      drive_file_url: 'https://drive.google.com/file/d/drv_ai_001/view',
      status: 'STORED_IN_DRIVE',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Phase 9 test fixture explicit rights confirmation',
    });

    const regenRes1 = await regenerateRoute.POST(
      makeAuthedReq('POST', `https://autoshorts.local/api/uploads/${job1.id}/metadata/regenerate`, {}),
      { params: Promise.resolve({ id: job1.id }) }
    );
    assert.strictEqual(regenRes1.status, 200, 'Auto-regen after similarity rejection must succeed');
    const regenBody1 = (await regenRes1.json()) as any;
    assert.strictEqual(geminiGenerateCalls, 2, 'Attempt 1 rejected on similarity -> regenerated cleanly on Attempt 2');
    assert.strictEqual(geminiDeleteCalls, 1, 'Temporary Gemini file must be deleted after analysis');
    assert.strictEqual(regenBody1.job.original_caption, igSample, 'Original Instagram caption stored separately');
    assert.ok(regenBody1.job.ai_youtube_title.length <= 100, 'AI title <= 100 chars');
    assert.notStrictEqual(regenBody1.job.ai_youtube_title, igSample, 'YouTube title differs from IG caption');
    assert.strictEqual(regenBody1.job.ai_originality_status, 'PASSED');
    assert.strictEqual(regenBody1.job.ai_generation_status, 'COMPLETED');
    assert.strictEqual(regenBody1.job.ai_youtube_category, 'Pets & Animals');
    assert.strictEqual(regenBody1.job.ai_youtube_category_id, '15');

    // Verify retry reuses saved validated metadata with 0 additional Gemini calls
    const reused = await AiMetadataCoordinator.ensureValidatedMetadataForJob(job1.id);
    assert.strictEqual(reused.reusedFromCache, true, 'Retry must reuse cached validated metadata');
    assert.strictEqual(geminiGenerateCalls, 2, 'Zero duplicate Gemini API calls on reuse');

    // Explicit manual regeneration refreshes metadata
    returnCopiedFirst = false;
    const regenRes2 = await regenerateRoute.POST(
      makeAuthedReq('POST', `https://autoshorts.local/api/uploads/${job1.id}/metadata/regenerate`, {}),
      { params: Promise.resolve({ id: job1.id }) }
    );
    assert.strictEqual(regenRes2.status, 200);
    const regenBody2 = (await regenRes2.json()) as any;
    assert.ok(
      regenBody2.job.ai_youtube_title.includes('Regenerated Spotlight'),
      'Manual Regenerate Metadata must update to fresh validated title'
    );
    console.log('  ✓ PASS: Gemini generated original metadata, auto-regenerated on copy, deleted temp file, & cached.');

    // -----------------------------------------------------------------------
    // SCENARIO 4: Gemini Failure Holds Reel Cleanly (Zero Caption Fallback)
    // -----------------------------------------------------------------------
    console.log('[Scenario 4] Gemini failure & strict zero-caption-fallback hold...');
    let ytAttemptedOnHeldJob = 0;
    const jobFailAi = await Repository.addUploadJob({
      reel_id: 'reel_Phase9AiFail',
      shortcode: 'Phase9AiFail',
      account_username: 'zackdfilms',
      caption: igSample,
      original_reel_url: 'https://www.instagram.com/reel/Phase9AiFail/',
      drive_file_id: 'drv_ai_001',
      drive_file_url: 'https://drive.google.com/file/d/drv_ai_001/view',
      status: 'STORED_IN_DRIVE',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Phase 9 test fixture explicit rights confirmation',
    });

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.includes('drive/v3/files/drv_ai_001?alt=media')) {
        return new Response(validMp4Stub, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(validMp4Stub.byteLength) },
        });
      }
      if (urlStr.includes('drive/v3/files/drv_ai_001')) {
        return new Response(
          JSON.stringify({ id: 'drv_ai_001', size: String(validMp4Stub.byteLength), trashed: false, mimeType: 'video/mp4' }),
          { status: 200 }
        );
      }
      if (urlStr.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response('Gemini Files Quota Exceeded', { status: 503 });
      }
      if (urlStr.includes('youtube/v3/videos')) {
        ytAttemptedOnHeldJob++;
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const failRegenRes = await regenerateRoute.POST(
      makeAuthedReq('POST', `https://autoshorts.local/api/uploads/${jobFailAi.id}/metadata/regenerate`, {}),
      { params: Promise.resolve({ id: jobFailAi.id }) }
    );
    assert.strictEqual(failRegenRes.status, 500);
    const heldAfterAiErr = await Repository.getUploadJobById(jobFailAi.id);
    assert.strictEqual(heldAfterAiErr?.ai_generation_status, 'FAILED');
    assert.strictEqual(heldAfterAiErr?.ai_originality_status, 'FAILED');
    assert.strictEqual(heldAfterAiErr?.youtube_title, null, 'Must NEVER fall back to Instagram caption');

    // Phase 10B safeguard check 1: Manual Publishing Authorization defaults to OFF (0)
    const unauthManualToggle = await manualAuthRoute.POST(
      new NextRequest('https://autoshorts.local/api/publishing/manual-authorization', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: true }),
      })
    );
    assert.strictEqual(unauthManualToggle.status, 401, 'Unauthenticated manual authorization toggle must return 401');

    const defaultAutoSettings = await Repository.getAutomationSettings();
    assert.strictEqual(
      defaultAutoSettings.manual_publish_enabled,
      false,
      'Manual publishing authorization MUST default to OFF (false)'
    );

    // Locked OFF -> Publish Now blocked on server (HTTP 403) while metadata preview/regeneration remains enabled
    const lockedRes = await publishNowRoute.POST(
      makeAuthedReq('POST', `https://autoshorts.local/api/uploads/${job1.id}/publish-now`, {
        confirmed: true,
        visibility: 'private',
      }),
      { params: Promise.resolve({ id: job1.id }) }
    );
    assert.strictEqual(lockedRes.status, 403, 'Publish Now must return 403 when manual publishing lock is OFF');
    const lockedJson = (await lockedRes.json()) as any;
    assert.strictEqual(lockedJson.code, 'MANUAL_PUBLISH_AUTHORIZATION_REQUIRED');

    let serviceLockedThrew = false;
    try {
      await PipelineService.publishJobNow(job1.id, { confirmed: true, visibility: 'private' });
    } catch (e: any) {
      serviceLockedThrew = String(e.message).includes('MANUAL_PUBLISH_AUTHORIZATION_REQUIRED');
    }
    assert.strictEqual(serviceLockedThrew, true, 'PipelineService.publishJobNow also enforces lock on server');

    // Generic /api/automation update must NOT bypass dedicated manual authorization control
    await automationRoute.POST(
      makeAuthedReq('POST', 'https://autoshorts.local/api/automation', {
        manual_publish_enabled: true,
        is_enabled: false,
      })
    );
    const afterGenericAuto = await Repository.getAutomationSettings();
    assert.strictEqual(
      afterGenericAuto.manual_publish_enabled,
      false,
      'Generic automation update must never unlock manual publishing'
    );

    // Explicitly authorize manual publishing while automated & scheduled remain OFF
    const authOnRes = await manualAuthRoute.POST(
      makeAuthedReq('POST', 'https://autoshorts.local/api/publishing/manual-authorization', {
        enabled: true,
        reason: 'Phase 9+10B controlled manual verification',
      })
    );
    assert.strictEqual(authOnRes.status, 200);
    const authOnJson = (await authOnRes.json()) as any;
    assert.strictEqual(authOnJson.manual_publish_enabled, true);
    assert.strictEqual(authOnJson.automated_publishing_enabled, false);
    assert.strictEqual(authOnJson.scheduled_publishing_enabled, false);

    // Now even with manual auth ON, unvalidated metadata STILL returns 409 AI_METADATA_REQUIRED!
    const heldPublishNow = await publishNowRoute.POST(
      makeAuthedReq('POST', `https://autoshorts.local/api/uploads/${jobFailAi.id}/publish-now`, {
        confirmed: true,
        visibility: 'private',
      }),
      { params: Promise.resolve({ id: jobFailAi.id }) }
    );
    assert.strictEqual(heldPublishNow.status, 409, 'Publish Now must refuse unvalidated/failed metadata');
    assert.strictEqual(ytAttemptedOnHeldJob, 0, 'Zero YouTube calls allowed when AI metadata failed');

    // Direct YouTubeService fallback refusal guard under PHASE9_STRICT_AI_METADATA=true
    let directYtThrew = false;
    try {
      await YouTubeService.initiateResumableUpload(
        { caption: igSample, sizeBytes: validMp4Stub.byteLength },
        'phase9_yt_token'
      );
    } catch (e: any) {
      directYtThrew = String(e.message).includes('AI_METADATA_REQUIRED');
    }
    assert.strictEqual(directYtThrew, true, 'YouTubeService refuses Instagram caption fallback');
    console.log('  ✓ PASS: Gemini failure held Reel with zero IG caption fallback & 0 YT uploads.');

    // -----------------------------------------------------------------------
    // SCENARIOS 6, 7, 8, 9, 10, 11: Publish Now, Paused Schedule Independence,
    // Concurrent Click Lock, Retry Reuse Without Duplicate, & API/UI Telemetry
    // -----------------------------------------------------------------------
    console.log('[Scenarios 6–11] Manual Publish Now while schedule paused, concurrency lock, & retry...');
    // Ensure automated schedule & automation engine are BOTH strictly PAUSED!
    await Repository.updatePublishingScheduleSettings({
      is_enabled: false,
      daily_target: 2,
      timezone: 'Asia/Kolkata',
      slots: ['12:00', '18:30'],
      min_interval_hours: 6.0,
      weekly_target: 14,
    });
    await Repository.updateAutomationSettings({
      is_enabled: false,
      max_uploads_per_day: 2,
      default_visibility: 'private',
    });

    // Seed a queued extra Reel to ensure Publish Now ONLY uploads the selected Reel!
    const unrelatedQueued = await Repository.addUploadJob({
      reel_id: 'reel_Phase9OtherQueued',
      shortcode: 'Phase9OtherQueued',
      account_username: 'zackdfilms',
      caption: 'Another queued reel',
      original_reel_url: 'https://www.instagram.com/reel/Phase9OtherQueued/',
      drive_file_id: 'drv_other_002',
      status: 'STORED_IN_DRIVE',
      rights_confirmed: true,
      rights_status: 'RIGHTS_CONFIRMED',
      rights_evidence: 'Phase 9 test fixture explicit rights confirmation',
    });

    let sentYouTubePayloads: any[] = [];
    let simulateFirstManualYtFail = true;
    const earlyMorningIst = istMs('2027-06-15', '08:15'); // Way before 12:00 IST slot!

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const urlStr = String(url);
      const method = (init?.method || 'GET').toUpperCase();

      if (urlStr.includes('drive/v3/files/drv_ai_001?alt=media')) {
        return new Response(method === 'HEAD' ? null : validMp4Stub, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(validMp4Stub.byteLength) },
        });
      }
      if (urlStr.includes('drive/v3/files/drv_ai_001')) {
        return new Response(
          JSON.stringify({ id: 'drv_ai_001', size: String(validMp4Stub.byteLength), trashed: false, mimeType: 'video/mp4' }),
          { status: 200 }
        );
      }
      if (urlStr.includes('youtube/v3/videos?uploadType=resumable')) {
        if (simulateFirstManualYtFail) {
          simulateFirstManualYtFail = false;
          return new Response('Simulated transient 503 during initiation', { status: 503 });
        }
        const parsed = JSON.parse(String(init?.body || '{}'));
        sentYouTubePayloads.push(parsed);
        return new Response(null, {
          status: 200,
          headers: { Location: 'https://upload.youtube.mock/session_manual_1' },
        });
      }
      if (urlStr === 'https://upload.youtube.mock/session_manual_1') {
        await new Promise((r) => setTimeout(r, 40)); // Overlap window for double-click race test
        return new Response(JSON.stringify({ id: 'yt_manual_p9_01' }), { status: 200 });
      }
      if (urlStr.includes('youtube/v3/videos?part=snippet')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'yt_manual_p9_01',
                snippet: { channelId: 'UC_PHASE9_STAGING' },
                status: { privacyStatus: 'private', uploadStatus: 'uploaded' },
              },
            ],
          }),
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    // Scenario 10a: First Publish Now fails before YT upload; validated metadata remains intact
    let failedManualThrew = false;
    try {
      await PipelineService.publishJobNow(job1.id, {
        confirmed: true,
        visibility: 'public', // Staging must force 'private'!
        nowMs: earlyMorningIst,
      });
    } catch {
      failedManualThrew = true;
    }
    assert.strictEqual(failedManualThrew, true, 'Simulated YouTube failure surfaces honestly');
    const afterManualFail = await Repository.getUploadJobById(job1.id);
    assert.strictEqual(afterManualFail?.status, 'FAILED');
    assert.strictEqual(afterManualFail?.ai_originality_status, 'PASSED', 'Validated AI metadata preserved on failure');

    // Scenario 9 + 10b: Concurrent simultaneous Publish Now clicks must reuse validated metadata (0 Gemini calls!) & upload EXACTLY ONCE!
    const callsBeforeConcurrent = geminiGenerateCalls;
    const [raceA, raceB] = await Promise.allSettled([
      PipelineService.publishJobNow(job1.id, {
        confirmed: true,
        visibility: 'public',
        nowMs: earlyMorningIst + 5000,
      }),
      PipelineService.publishJobNow(job1.id, {
        confirmed: true,
        visibility: 'public',
        nowMs: earlyMorningIst + 5000,
      }),
    ]);

    const succeeded = [raceA, raceB].filter((r) => r.status === 'fulfilled');
    const rejected = [raceA, raceB].filter((r) => r.status === 'rejected');
    assert.strictEqual(succeeded.length, 1, 'Exactly 1 concurrent Publish Now wins lock');
    assert.strictEqual(rejected.length, 1, 'Simultaneous click rejected by concurrent publish lock');
    assert.strictEqual(sentYouTubePayloads.length, 1, 'Exactly 1 YouTube upload executed');
    assert.strictEqual(geminiGenerateCalls, callsBeforeConcurrent, 'Retry reused validated metadata with 0 Gemini calls');

    // Verify metadata sent to YouTube matches AI metadata and Staging forced private
    const ytSnippet = sentYouTubePayloads[0].snippet;
    assert.ok(ytSnippet.title.includes('Regenerated Spotlight'), 'YouTube received validated AI title');
    assert.strictEqual(ytSnippet.categoryId, '15', 'YouTube received AI-selected category ID');
    assert.strictEqual(sentYouTubePayloads[0].status.privacyStatus, 'private', 'Staging enforced private visibility');

    // Repeated 3rd click after completion returns duplicatePrevented cleanly with 0 uploads
    const dupClick = await PipelineService.publishJobNow(job1.id, {
      confirmed: true,
      visibility: 'private',
      nowMs: earlyMorningIst + 10_000,
    });
    assert.strictEqual(dupClick.duplicatePrevented, true, 'Post-publish click prevents duplicate upload');
    assert.strictEqual(sentYouTubePayloads.length, 1, 'Still only 1 YouTube upload total');

    // Verify Scenario 8: schedule & unrelated queued job untouched!
    const schedAfter = await Repository.getPublishingScheduleSettings();
    const autoAfter = await Repository.getAutomationSettings();
    const otherJobAfter = await Repository.getUploadJobById(unrelatedQueued.id);
    assert.strictEqual(schedAfter.is_enabled, false, 'Manual Publish Now must NOT enable schedule');
    assert.strictEqual(autoAfter.is_enabled, false, 'Manual Publish Now must NOT enable auto poller');
    assert.strictEqual(otherJobAfter?.youtube_video_id, null, 'Other queued Reel must NOT be auto-published');

    // Scenario 11: Upload History & Dashboard APIs expose mode & AI metadata cleanly
    const uploadsRes = await uploadsRoute.GET(makeAuthedReq('GET', 'https://autoshorts.local/api/uploads'));
    const uploadsJson = (await uploadsRes.json()) as any;
    const apiJob1 = uploadsJson.jobs.find((j: any) => j.id === job1.id);
    assert.strictEqual(apiJob1.publishing_mode, 'MANUAL_IMMEDIATE');
    assert.strictEqual(apiJob1.ai_originality_status, 'PASSED');
    assert.strictEqual(apiJob1.original_caption, igSample);

    const dashRes = await dashboardRoute.GET(makeAuthedReq('GET', 'https://autoshorts.local/api/dashboard'));
    const dashJson = (await dashRes.json()) as any;
    const dashJob1 = dashJson.metrics.ingestion.jobs.find((j: any) => j.id === job1.id);
    assert.strictEqual(dashJob1.publishingMode, 'MANUAL_IMMEDIATE');
    assert.strictEqual(dashJob1.aiOriginalityStatus, 'PASSED');
    assert.strictEqual(dashJson.metrics.ingestion.manualPublishing.isEnabled, true);

    // Re-lock manual publishing OFF, confirm audit log entry & immediate re-enforcement without touching schedule
    const lockOffRes = await manualAuthRoute.POST(
      makeAuthedReq('POST', 'https://autoshorts.local/api/publishing/manual-authorization', {
        enabled: false,
        reason: 'Restore Production lock OFF',
      })
    );
    assert.strictEqual(lockOffRes.status, 200);
    const blockedAgainRes = await publishNowRoute.POST(
      makeAuthedReq('POST', `https://autoshorts.local/api/uploads/${unrelatedQueued.id}/publish-now`, {
        confirmed: true,
        visibility: 'private',
      }),
      { params: Promise.resolve({ id: unrelatedQueued.id }) }
    );
    assert.strictEqual(blockedAgainRes.status, 403, 'Locking manual publishing OFF re-blocks Publish Now immediately');
    const authLogs = (await Repository.getActivityLogs(50)).filter(
      (l) => l.event_type === 'MANUAL_PUBLISH_AUTHORIZATION_UPDATED'
    );
    assert(authLogs.length >= 2, 'Authorization state transitions recorded in activity_logs audit trail');
    console.log('  ✓ PASS: Publish Now worked when authorized (schedule paused), refused when locked OFF, blocked races, & audited.');

    // -----------------------------------------------------------------------
    // SCENARIO 5: Automated Scheduled Publishing uses AI Metadata (No IG Copy)
    // -----------------------------------------------------------------------
    console.log('[Scenario 5] Automated Scheduled Publishing uses Gemini original metadata...');
    await Repository.updatePublishingScheduleSettings({ is_enabled: true });
    const schedSlotIst = istMs('2027-06-16', '12:00');
    let scheduledYtPayload: any = null;

    globalThis.fetch = (async (url: any, init?: RequestInit) => {
      const urlStr = String(url);
      const method = (init?.method || 'GET').toUpperCase();
      if (urlStr.startsWith('https://cdn.example.com/sched_clip.mp4')) {
        return new Response(method === 'HEAD' ? null : validMp4Stub, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(validMp4Stub.byteLength) },
        });
      }
      if (urlStr.includes('upload/drive/v3/files')) {
        if (urlStr.includes('uploadType=resumable') && method === 'POST') {
          return new Response(null, { status: 200, headers: { Location: 'https://upload.drive.mock/sched_drv_1' } });
        }
        return new Response(
          JSON.stringify({ id: 'drv_sched_001', webViewLink: 'https://drive.google.com/file/d/drv_sched_001/view', size: String(validMp4Stub.byteLength) }),
          { status: 200 }
        );
      }
      if (urlStr === 'https://upload.drive.mock/sched_drv_1') {
        return new Response(
          JSON.stringify({ id: 'drv_sched_001', webViewLink: 'https://drive.google.com/file/d/drv_sched_001/view', size: String(validMp4Stub.byteLength) }),
          { status: 200 }
        );
      }
      if (urlStr.includes('drive/v3/files?q=')) {
        if (urlStr.includes('vnd.google-apps.folder')) {
          return new Response(JSON.stringify({ files: [{ id: 'fld_staging', name: 'Instagram Reels Backup Staging' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ files: [] }), { status: 200 });
      }
      if (urlStr.includes('drive/v3/files/drv_sched_001?alt=media')) {
        return new Response(method === 'HEAD' ? null : validMp4Stub, {
          status: 200,
          headers: { 'content-type': 'video/mp4', 'content-length': String(validMp4Stub.byteLength) },
        });
      }
      if (urlStr.includes('drive/v3/files/drv_sched_001')) {
        return new Response(
          JSON.stringify({ id: 'drv_sched_001', size: String(validMp4Stub.byteLength), trashed: false, mimeType: 'video/mp4' }),
          { status: 200 }
        );
      }
      if (urlStr.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, { status: 200, headers: { 'X-Goog-Upload-URL': 'https://gemini.upload.mock/sched_sess' } });
      }
      if (urlStr === 'https://gemini.upload.mock/sched_sess') {
        return new Response(
          JSON.stringify({
            file: { name: 'files/gem_sched_1', uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_sched_1', state: 'ACTIVE' },
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('generativelanguage.googleapis.com/v1beta/files/gem_sched_1') && method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (urlStr.includes(':generateContent')) {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        title: 'Visual Breakdown of Ocean Bioluminescence Along Night Waves',
                        caption: 'Breaking waves illuminate a dark coastline with glowing blue plankton.',
                        description:
                          'Nighttime ocean waves glow bright cyan as bioluminescent organisms react to motion.\n\n#Shorts #Bioluminescence #OceanScience #NightWaves',
                        hashtags: ['#Shorts', '#Bioluminescence', '#OceanScience', '#NightWaves'],
                        keywords: ['bioluminescence', 'glowing ocean', 'night waves', 'marine science'],
                        category: 'Science & Technology',
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (urlStr.includes('youtube/v3/videos?uploadType=resumable')) {
        scheduledYtPayload = JSON.parse(String(init?.body || '{}'));
        return new Response(null, { status: 200, headers: { Location: 'https://upload.youtube.mock/sched_yt_1' } });
      }
      if (urlStr === 'https://upload.youtube.mock/sched_yt_1') {
        return new Response(JSON.stringify({ id: 'yt_sched_p9_01' }), { status: 200 });
      }
      if (urlStr.includes('youtube/v3/videos?part=snippet')) {
        return new Response(
          JSON.stringify({ items: [{ id: 'yt_sched_p9_01', status: { privacyStatus: 'private', uploadStatus: 'uploaded' } }] }),
          { status: 200 }
        );
      }
      console.warn('[Scenario 5 unmocked fetch]', method, urlStr);
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const schedResult = await PipelineService.processSubmission(
      {
        reelUrl: 'https://www.instagram.com/reel/Phase9Sched01/',
        directVideoUrl: 'https://cdn.example.com/sched_clip.mp4',
        captionOverride: 'Incredible blue waves glowing in California!! #california #glowingocean',
        confirmedRights: true,
      },
      { nowMs: schedSlotIst, requireAiMetadata: true }
    );
    assert.strictEqual(
      schedResult.status,
      'COMPLETED',
      `Expected Scenario 5 COMPLETED but got ${JSON.stringify(schedResult)}`
    );
    assert.strictEqual(schedResult.publishing_mode, 'SCHEDULED');
    assert.strictEqual(schedResult.ai_originality_status, 'PASSED');
    assert.strictEqual(scheduledYtPayload.snippet.title, 'Visual Breakdown of Ocean Bioluminescence Along Night Waves');
    assert.strictEqual(scheduledYtPayload.snippet.categoryId, '28');
    console.log('  ✓ PASS: Automated scheduled publish used Gemini original metadata & Science category (28).');

    // Scenario 12: Zero-Local-SSD & 8 MiB Gemini Chunk Granularity invariant
    const largeBytes = 9 * 1024 * 1024 + 512; // 9 MiB + 512 B
    const chunkSizes: number[] = [];
    const chunkCmds: string[] = [];
    const largeMockFetch = (async (url: any, init?: RequestInit) => {
      const u = String(url);
      if (u.includes('generativelanguage.googleapis.com/upload/v1beta/files')) {
        return new Response(null, {
          status: 200,
          headers: {
            'X-Goog-Upload-URL': 'https://gemini.upload.mock/granularity_8m',
            'X-Goog-Upload-Chunk-Granularity': '8388608',
          },
        });
      }
      if (u === 'https://drive.stream.mock/large.mp4') {
        const stream = new ReadableStream({
          start(controller) {
            // Stream in 1 MiB slices to exercise multi-chunk buffering
            let remaining = largeBytes;
            while (remaining > 0) {
              const sliceLen = Math.min(1024 * 1024, remaining);
              controller.enqueue(new Uint8Array(sliceLen));
              remaining -= sliceLen;
            }
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      }
      if (u === 'https://gemini.upload.mock/granularity_8m') {
        const hdrs = init?.headers as Record<string, string>;
        const len = Number(hdrs['Content-Length']);
        const cmd = hdrs['X-Goog-Upload-Command'];
        chunkSizes.push(len);
        chunkCmds.push(cmd);
        if (cmd === 'upload' && len % 8388608 !== 0) {
          return new Response(`Chunk ${len} is not a multiple of 8388608`, { status: 400 });
        }
        return new Response(
          cmd.includes('finalize')
            ? JSON.stringify({ file: { name: 'files/gem_8m', uri: 'https://generativelanguage.googleapis.com/v1beta/files/gem_8m', state: 'ACTIVE' } })
            : null,
          { status: 200 }
        );
      }
      return new Response('Not found', { status: 404 });
    }) as typeof fetch;

    const uploaded8m = await GeminiVideoAiService.uploadStreamToGeminiFiles(
      'https://drive.stream.mock/large.mp4',
      'Bearer drv_tok',
      'large_clip.mp4',
      largeBytes,
      'mock_gem_key',
      largeMockFetch
    );
    assert.strictEqual(uploaded8m.fileName, 'files/gem_8m');
    assert.deepStrictEqual(chunkSizes, [8388608, 1049088]);
    assert.deepStrictEqual(chunkCmds, ['upload', 'upload, finalize']);

    const rootFilesAfter = fs.readdirSync(process.cwd()).length;
    assert.strictEqual(rootFilesBefore, rootFilesAfter, 'Zero local disk files written');
    console.log('  ✓ PASS: Zero-local-SSD & 8 MiB Gemini chunk granularity preserved.');

    console.log('\n================================================================');
    console.log('PHASE 9 TEST SUITE: ALL 12 SCENARIOS VERIFIED & PASSED');
    console.log('================================================================');
  } finally {
    globalThis.fetch = origFetch;
    if (origEnv !== undefined) process.env.ENVIRONMENT = origEnv;
    else delete process.env.ENVIRONMENT;
    if (origPassive !== undefined) process.env.PASSIVE_STAGING_MODE = origPassive;
    else delete process.env.PASSIVE_STAGING_MODE;
    if (origNodeEnv !== undefined) process.env.NODE_ENV = origNodeEnv;
    else delete process.env.NODE_ENV;
    if (origGeminiKey !== undefined) process.env.GEMINI_API_KEY = origGeminiKey;
    else delete process.env.GEMINI_API_KEY;
    if (origStrictAi !== undefined) process.env.PHASE9_STRICT_AI_METADATA = origStrictAi;
    else delete process.env.PHASE9_STRICT_AI_METADATA;
  }
}

runPhase9Tests().catch((err) => {
  console.error('Phase 9 test suite failed:', err);
  process.exit(1);
});
