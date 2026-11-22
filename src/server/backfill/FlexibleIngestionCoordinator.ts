/**
 * FlexibleIngestionCoordinator.ts
 *
 * Multi-Source Ingestion & Automatic Fallback Coordinator for AutoShorts.
 *
 * Strict Compliance:
 * - Evaluates ingestion sources in priority order:
 *   1. Source A: Creator-Authorized Original Media (CreatorOriginalMediaProvider)
 *   2. Source B: Authorized Google Drive Content (GoogleDriveBackfillProvider)
 *   3. Source C: Creator-Authorized Instagram Export (InstagramExportBackfillProvider)
 *   4. Source D: Creator-Authorized Direct Manifest (DirectManifestBackfillProvider)
 *   5. Source E: Public Profile Web Discovery (PublicWebBackfillProvider)
 *      (with optional secondary RemoteReclipBackfillProvider fallback)
 * - Returns detailed SourceEvaluationEntry diagnostics for every source evaluated.
 * - If public discovery is LOGIN_GATED or fails, provides actionable guidance detailing
 *   the alternative authorized ingestion sources available without Meta APIs.
 */

import {
  IBackfillDiscoveryProvider,
  BackfillDiscoveryResult,
  BackfillDiscoveryOptions,
  SourceEvaluationEntry,
} from './providers/types';
import { CreatorOriginalMediaProvider } from './providers/CreatorOriginalMediaProvider';
import { GoogleDriveBackfillProvider } from './providers/GoogleDriveBackfillProvider';
import { InstagramExportBackfillProvider } from './providers/InstagramExportBackfillProvider';
import { DirectManifestBackfillProvider } from './providers/DirectManifestBackfillProvider';
import { PublicWebBackfillProvider } from './providers/PublicWebBackfillProvider';
import { RemoteReclipBackfillProvider } from './providers/RemoteReclipBackfillProvider';
import { IngestionSourceType } from '@/types/backfill';

export class FlexibleIngestionCoordinator {
  private static creatorMediaProvider = new CreatorOriginalMediaProvider();
  private static googleDriveProvider = new GoogleDriveBackfillProvider();
  private static exportProvider = new InstagramExportBackfillProvider();
  private static manifestProvider = new DirectManifestBackfillProvider();
  private static webProvider = new PublicWebBackfillProvider();
  private static remoteProvider = new RemoteReclipBackfillProvider();

  /**
   * Discovers and resolves Reels using flexible multi-source ingestion with priority fallback.
   */
  static async discoverProfileReels(
    profileUrl: string,
    username: string,
    options?: BackfillDiscoveryOptions
  ): Promise<BackfillDiscoveryResult> {
    const cleanUsername = username.trim().replace(/^@/, '');
    const evaluations: SourceEvaluationEntry[] = [];
    const strategy = options?.sourceSelectionStrategy || 'AUTOMATIC_FALLBACK';

    // -------------------------------------------------------------------------
    // SOURCE A: Creator-Authorized Original Media
    // -------------------------------------------------------------------------
    const hasSourceAInput = Boolean(
      options?.directVideoUrl ||
      (options?.candidates && options.candidates.some((c) => Boolean(c.mediaUrl) && c.sourceType === 'CREATOR_ORIGINAL_MEDIA')) ||
      strategy === 'CREATOR_ORIGINAL_MEDIA'
    );

    if (hasSourceAInput || strategy === 'CREATOR_ORIGINAL_MEDIA') {
      try {
        const resA = await this.creatorMediaProvider.discoverReels(profileUrl, cleanUsername, options);
        evaluations.push({
          sourceType: 'CREATOR_ORIGINAL_MEDIA',
          attempted: true,
          success: resA.success,
          reelsCount: resA.reels?.length || 0,
          reason: resA.success ? 'Successfully ingested creator original media' : resA.error,
        });

        if (resA.success && resA.reels.length > 0) {
          return {
            ...resA,
            selectedSource: 'CREATOR_ORIGINAL_MEDIA',
            sourceEvaluations: evaluations,
          };
        }
      } catch (err) {
        evaluations.push({
          sourceType: 'CREATOR_ORIGINAL_MEDIA',
          attempted: true,
          success: false,
          reason: (err as Error).message,
        });
      }

      if (strategy === 'CREATOR_ORIGINAL_MEDIA') {
        return {
          success: false,
          provider: 'CREATOR_ORIGINAL_MEDIA',
          status: 'SOURCE_VALIDATION_FAILED',
          reels: [],
          hasTraversedAllPages: false,
          selectedSource: 'CREATOR_ORIGINAL_MEDIA',
          sourceEvaluations: evaluations,
          error: evaluations[evaluations.length - 1]?.reason || 'Creator original media ingestion failed.',
        };
      }
    } else {
      evaluations.push({
        sourceType: 'CREATOR_ORIGINAL_MEDIA',
        attempted: false,
        success: false,
        reason: 'No direct video URL or original media candidates supplied',
      });
    }

    // -------------------------------------------------------------------------
    // SOURCE B: Authorized Google Drive Content
    // -------------------------------------------------------------------------
    const hasSourceBInput = Boolean(
      options?.driveFolderId ||
      (options?.driveFileIds && options.driveFileIds.length > 0) ||
      strategy === 'GOOGLE_DRIVE_CONTENT'
    );

    if (hasSourceBInput || strategy === 'GOOGLE_DRIVE_CONTENT') {
      try {
        const resB = await this.googleDriveProvider.discoverReels(profileUrl, cleanUsername, options);
        evaluations.push({
          sourceType: 'GOOGLE_DRIVE_CONTENT',
          attempted: true,
          success: resB.success,
          reelsCount: resB.reels?.length || 0,
          reason: resB.success ? 'Successfully retrieved files from Google Drive' : resB.error,
        });

        if (resB.success && resB.reels.length > 0) {
          return {
            ...resB,
            selectedSource: 'GOOGLE_DRIVE_CONTENT',
            sourceEvaluations: evaluations,
          };
        }
      } catch (err) {
        evaluations.push({
          sourceType: 'GOOGLE_DRIVE_CONTENT',
          attempted: true,
          success: false,
          reason: (err as Error).message,
        });
      }

      if (strategy === 'GOOGLE_DRIVE_CONTENT') {
        return {
          success: false,
          provider: 'GOOGLE_DRIVE',
          status: 'SOURCE_VALIDATION_FAILED',
          reels: [],
          hasTraversedAllPages: false,
          selectedSource: 'GOOGLE_DRIVE_CONTENT',
          sourceEvaluations: evaluations,
          error: evaluations[evaluations.length - 1]?.reason || 'Google Drive ingestion failed.',
        };
      }
    } else {
      evaluations.push({
        sourceType: 'GOOGLE_DRIVE_CONTENT',
        attempted: false,
        success: false,
        reason: 'No Google Drive folder ID or file IDs provided',
      });
    }

    // -------------------------------------------------------------------------
    // SOURCE C: Creator-Authorized Instagram Export
    // -------------------------------------------------------------------------
    const hasSourceCInput = Boolean(
      options?.exportJson ||
      options?.exportUrl ||
      strategy === 'INSTAGRAM_EXPORT'
    );

    if (hasSourceCInput || strategy === 'INSTAGRAM_EXPORT') {
      try {
        const resC = await this.exportProvider.discoverReels(profileUrl, cleanUsername, options);
        evaluations.push({
          sourceType: 'INSTAGRAM_EXPORT',
          attempted: true,
          success: resC.success,
          reelsCount: resC.reels?.length || 0,
          reason: resC.success ? 'Successfully parsed Instagram export' : resC.error,
        });

        if (resC.success && resC.reels.length > 0) {
          return {
            ...resC,
            selectedSource: 'INSTAGRAM_EXPORT',
            sourceEvaluations: evaluations,
          };
        }
      } catch (err) {
        evaluations.push({
          sourceType: 'INSTAGRAM_EXPORT',
          attempted: true,
          success: false,
          reason: (err as Error).message,
        });
      }

      if (strategy === 'INSTAGRAM_EXPORT') {
        const lastErr = evaluations[evaluations.length - 1]?.reason || 'Instagram export ingestion failed.';
        return {
          success: false,
          provider: 'INSTAGRAM_EXPORT',
          status: lastErr.includes('not valid JSON') || lastErr.includes('Unrecognized') ? 'EXPORT_UNSUPPORTED' : 'SOURCE_VALIDATION_FAILED',
          reels: [],
          hasTraversedAllPages: false,
          selectedSource: 'INSTAGRAM_EXPORT',
          sourceEvaluations: evaluations,
          error: lastErr,
        };
      }
    } else {
      evaluations.push({
        sourceType: 'INSTAGRAM_EXPORT',
        attempted: false,
        success: false,
        reason: 'No Instagram export JSON or URL provided',
      });
    }

    // -------------------------------------------------------------------------
    // SOURCE D: Creator-Authorized Direct Manifest
    // -------------------------------------------------------------------------
    const hasSourceDInput = Boolean(
      options?.manifestJson ||
      options?.manifestUrl ||
      (options?.candidates && options.candidates.length > 0) ||
      strategy === 'CREATOR_MANIFEST'
    );

    if (hasSourceDInput || strategy === 'CREATOR_MANIFEST') {
      try {
        const resD = await this.manifestProvider.discoverReels(profileUrl, cleanUsername, options);
        evaluations.push({
          sourceType: 'CREATOR_MANIFEST',
          attempted: true,
          success: resD.success,
          reelsCount: resD.reels?.length || 0,
          reason: resD.success ? 'Successfully loaded authorized manifest' : resD.error,
        });

        if (resD.success && resD.reels.length > 0) {
          return {
            ...resD,
            selectedSource: 'CREATOR_MANIFEST',
            sourceEvaluations: evaluations,
          };
        }
      } catch (err) {
        evaluations.push({
          sourceType: 'CREATOR_MANIFEST',
          attempted: true,
          success: false,
          reason: (err as Error).message,
        });
      }

      if (strategy === 'CREATOR_MANIFEST') {
        return {
          success: false,
          provider: 'DIRECT_MANIFEST',
          status: 'SOURCE_VALIDATION_FAILED',
          reels: [],
          hasTraversedAllPages: false,
          selectedSource: 'CREATOR_MANIFEST',
          sourceEvaluations: evaluations,
          error: evaluations[evaluations.length - 1]?.reason || 'Authorized manifest parsing failed.',
        };
      }
    } else {
      evaluations.push({
        sourceType: 'CREATOR_MANIFEST',
        attempted: false,
        success: false,
        reason: 'No creator manifest JSON, URL, or candidate list provided',
      });
    }

    // -------------------------------------------------------------------------
    // SOURCE E: Public Web Discovery (with Remote Resolver fallback)
    // -------------------------------------------------------------------------
    try {
      const resE = await this.webProvider.discoverReels(profileUrl, cleanUsername, {
        customHtml: options?.customHtml,
        maxItems: options?.maxItems,
      });

      evaluations.push({
        sourceType: 'PUBLIC_PROFILE',
        attempted: true,
        success: resE.success,
        reelsCount: resE.reels?.length || 0,
        reason: resE.success ? 'Public web reels discovered' : resE.error,
      });

      if (resE.success && resE.reels.length > 0) {
        return {
          ...resE,
          selectedSource: 'PUBLIC_PROFILE',
          sourceEvaluations: evaluations,
        };
      }

      // Check remote resolver if configured
      const serviceUrl =
        options?.serviceUrl ||
        process.env.BACKFILL_RESOLVER_SERVICE_URL ||
        process.env.RECLIP_SERVICE_URL;

      if (serviceUrl) {
        const resRemote = await this.remoteProvider.discoverReels(profileUrl, cleanUsername, {
          serviceUrl,
        });

        evaluations.push({
          sourceType: 'PUBLIC_PROFILE',
          attempted: true,
          success: resRemote.success,
          reelsCount: resRemote.reels?.length || 0,
          reason: resRemote.success ? 'Remote resolver reels discovered' : resRemote.error,
        });

        if (resRemote.success && resRemote.reels.length > 0) {
          return {
            ...resRemote,
            selectedSource: 'PUBLIC_PROFILE',
            sourceEvaluations: evaluations,
          };
        }
      }

      // Formulate clear, actionable diagnosis
      let actionableError = resE.error || 'Public discovery could not resolve reels.';
      if (resE.status === 'LOGIN_GATED') {
        actionableError =
          `Instagram profile @${cleanUsername} requires authentication (anonymous web request was LOGIN_GATED).\n` +
          `Because you own or are authorized to publish content for @${cleanUsername}, AutoShorts supports 4 non-Meta ingestion alternatives:\n` +
          `  1. Source A: Creator Original Media — direct MP4 video URL\n` +
          `  2. Source B: Authorized Google Drive — folder ID or file IDs with drive.file authorization\n` +
          `  3. Source C: Instagram Data Export — "Download Your Information" JSON export file\n` +
          `  4. Source D: Authorized Manifest — structured JSON manifest or candidate list`;
      }

      return {
        success: false,
        provider: resE.provider,
        status: resE.status,
        reels: [],
        hasTraversedAllPages: false,
        sourceEvaluations: evaluations,
        error: actionableError,
      };
    } catch (err) {
      evaluations.push({
        sourceType: 'PUBLIC_PROFILE',
        attempted: true,
        success: false,
        reason: (err as Error).message,
      });

      return {
        success: false,
        provider: 'PUBLIC_WEB',
        status: 'FAILED',
        reels: [],
        hasTraversedAllPages: false,
        sourceEvaluations: evaluations,
        error: `Public discovery failed: ${(err as Error).message}`,
      };
    }
  }
}
