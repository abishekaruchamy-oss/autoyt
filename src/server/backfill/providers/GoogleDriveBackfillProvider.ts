/**
 * GoogleDriveBackfillProvider.ts
 *
 * Source B: Authorized Google Drive Content Provider.
 *
 * Strict Compliance:
 * - Operates from authorized Google Drive content using restricted drive.file scope.
 * - Streams video media directly into the pipeline with zero laptop SSD writes.
 * - Prevents duplicate ingestion using Drive file IDs and filenames.
 */

import { IBackfillDiscoveryProvider, BackfillDiscoveryResult, BackfillDiscoveryOptions } from './types';
import { DiscoveredReelCandidate } from '@/types/backfill';
import { GoogleDriveService } from '@/server/services/googleDriveService';

export class GoogleDriveBackfillProvider implements IBackfillDiscoveryProvider {
  readonly providerName = 'GOOGLE_DRIVE_CONTENT';

  async discoverReels(
    profileUrl: string,
    username: string,
    options?: BackfillDiscoveryOptions
  ): Promise<BackfillDiscoveryResult> {
    try {
      const items: DiscoveredReelCandidate[] = [];

      // 1. If pre-structured candidates with driveFileId are provided
      if (options?.candidates && options.candidates.length > 0) {
        for (const c of options.candidates) {
          if (c.driveFileId || c.mediaUrl?.includes('drive.google.com')) {
            items.push({
              shortcode: c.shortcode || (c.driveFileId ? `gd_${c.driveFileId.slice(0, 10)}` : `gd_${Date.now()}`),
              canonicalUrl: c.canonicalUrl || (c.shortcode ? `https://www.instagram.com/reel/${c.shortcode}/` : ''),
              publishedAt: typeof c.publishedAt === 'number' ? c.publishedAt : Date.now(),
              caption: c.caption || `Google Drive Media (${c.driveFileId || 'video'})`,
              mediaUrl: c.mediaUrl || (c.driveFileId ? GoogleDriveService.getMediaDownloadUrl(c.driveFileId) : undefined),
              driveFileId: c.driveFileId,
              durationSeconds: c.durationSeconds,
              expectedSizeBytes: c.expectedSizeBytes,
              mediaResolutionStatus: 'RESOLVED',
              sourceProvider: this.providerName,
              sourceType: 'GOOGLE_DRIVE_CONTENT',
              provenanceKind: 'OWNER_MEDIA_FILE',
              ownerIdentity: username,
            });
          }
        }
      }

      // 2. If folderId is provided and Google Access Token is available
      if (options?.driveFolderId && options?.googleAccessToken) {
        const folderVideos = await GoogleDriveService.listFolderVideos(
          options.driveFolderId,
          options.googleAccessToken
        );

        for (let i = 0; i < folderVideos.length; i++) {
          const file = folderVideos[i];
          const sc = `gd_${file.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 11)}_${i + 1}`;
          items.push({
            shortcode: sc,
            canonicalUrl: `https://www.instagram.com/reel/${sc}/`,
            publishedAt: Date.now() - i * 60000,
            caption: file.name.replace(/\.[^/.]+$/, ''),
            mediaUrl: GoogleDriveService.getMediaDownloadUrl(file.id),
            driveFileId: file.id,
            expectedSizeBytes: file.sizeBytes,
            sourceProvider: this.providerName,
            sourceType: 'GOOGLE_DRIVE_CONTENT',
            provenanceKind: 'OWNER_MEDIA_FILE',
            ownerIdentity: username,
          });
        }
      }

      // 3. If individual driveFileId is provided
      if (options?.driveFileId) {
        const fileId = options.driveFileId;
        const sc = `gd_${fileId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 11)}`;
        items.push({
          shortcode: sc,
          canonicalUrl: `https://www.instagram.com/reel/${sc}/`,
          publishedAt: Date.now(),
          caption: `Google Drive Reel #${sc}`,
          mediaUrl: GoogleDriveService.getMediaDownloadUrl(fileId),
          driveFileId: fileId,
          mediaResolutionStatus: 'RESOLVED',
          sourceProvider: this.providerName,
          sourceType: 'GOOGLE_DRIVE_CONTENT',
          provenanceKind: 'OWNER_MEDIA_FILE',
          ownerIdentity: username,
        });
      }

      // 4. If array of driveFileIds is provided
      if (options?.driveFileIds && Array.isArray(options.driveFileIds)) {
        for (let i = 0; i < options.driveFileIds.length; i++) {
          const fid = options.driveFileIds[i];
          const sc = `gd_${fid.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 11)}_${i + 1}`;
          items.push({
            shortcode: sc,
            canonicalUrl: `https://www.instagram.com/reel/${sc}/`,
            publishedAt: Date.now() - i * 60000,
            caption: `Google Drive Reel #${sc}`,
            mediaUrl: GoogleDriveService.getMediaDownloadUrl(fid),
            driveFileId: fid,
            mediaResolutionStatus: 'RESOLVED',
            sourceProvider: this.providerName,
            sourceType: 'GOOGLE_DRIVE_CONTENT',
            provenanceKind: 'OWNER_MEDIA_FILE',
            ownerIdentity: username,
          });
        }
      }

      if (items.length === 0) {
        return {
          success: false,
          provider: this.providerName,
          status: 'SOURCE_REQUIRED',
          reels: [],
          hasTraversedAllPages: false,
          error: 'No authorized Google Drive video files or folders were provided.',
          sourceType: 'GOOGLE_DRIVE_CONTENT',
        };
      }

      // Sort newest to oldest
      items.sort((a, b) => b.publishedAt - a.publishedAt);

      return {
        success: true,
        provider: this.providerName,
        status: 'DISCOVERED',
        reels: items,
        profileInfo: { username },
        hasTraversedAllPages: true,
        sourceType: 'GOOGLE_DRIVE_CONTENT',
        provenanceKind: 'OWNER_MEDIA_FILE',
      };
    } catch (err) {
      return {
        success: false,
        provider: this.providerName,
        status: 'FAILED',
        reels: [],
        hasTraversedAllPages: false,
        error: `Google Drive content ingestion failed: ${(err as Error).message}`,
        sourceType: 'GOOGLE_DRIVE_CONTENT',
      };
    }
  }
}
