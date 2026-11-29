/**
 * instagramSourceService.ts
 * AutoShorts Monitored Instagram Profile Source Configuration & Management
 */

import { randomUUID } from 'node:crypto';
import { Repository } from '../db/repository';
import { InstagramSource } from '@/types';

export interface CreateInstagramSourceOptions {
  profileUrlOrUsername: string;
  assignedApifyAccountId?: string;
  scraperActorId?: string;
  scraperTaskId?: string;
  monitoringFrequencyHours?: number;
  maxBatchSize?: number;
}

export class InstagramSourceService {
  /**
   * Cleans and normalizes an Instagram profile URL or @username into canonical form.
   */
  static cleanUsername(input: string): string {
    if (!input || typeof input !== 'string') return '';
    let val = input.trim();
    if (val.includes('://') || val.toLowerCase().includes('instagram.com/')) {
      try {
        const parsed = new URL(val.includes('://') ? val : `https://${val}`);
        const host = parsed.hostname.toLowerCase();
        const isIg =
          host === 'instagram.com' ||
          host === 'www.instagram.com' ||
          host === 'm.instagram.com' ||
          host.endsWith('.instagram.com');
        if (!isIg || parsed.username || parsed.password) {
          return '';
        }
        const firstSeg = parsed.pathname.split('/').filter(Boolean)[0] || '';
        val = firstSeg;
      } catch {
        return '';
      }
    }
    const cleaned = val.replace(/^@/, '').replace(/\/$/, '');
    const reserved = new Set(['reel', 'reels', 'p', 'tv', 'explore', 'accounts', 'stories', 'direct']);
    if (!cleaned || reserved.has(cleaned.toLowerCase()) || !/^[a-zA-Z0-9._]{1,30}$/.test(cleaned)) {
      return '';
    }
    return cleaned;
  }

  /**
   * Registers a new monitored Instagram source with fail-closed URL/username and Apify account checks.
   */
  static async createSource(options: CreateInstagramSourceOptions): Promise<InstagramSource> {
    const username = this.cleanUsername(options.profileUrlOrUsername);
    if (!username) {
      throw new Error(`Invalid Instagram username or profile URL: '${options.profileUrlOrUsername}'`);
    }

    const existing = await Repository.getInstagramSourceByUsername(username);
    if (existing) {
      return existing;
    }

    let apifyAccountId = options.assignedApifyAccountId;
    if (apifyAccountId) {
      const assigned = await Repository.getApifyAccount(apifyAccountId);
      if (!assigned) {
        throw new Error(`Assigned Apify account '${apifyAccountId}' not found.`);
      }
    } else {
      const defaultAccount = await Repository.getDefaultApifyAccount();
      apifyAccountId = defaultAccount?.id;
    }

    const freqHours = Math.max(1, Math.min(168, Number(options.monitoringFrequencyHours) || 6));
    const maxBatch = Math.max(1, Math.min(200, Number(options.maxBatchSize) || 100));

    const nowIso = new Date().toISOString();
    const source: InstagramSource = {
      id: `source_${randomUUID()}`,
      profile_url: `https://www.instagram.com/${username}/`,
      username,
      display_name: `@${username}`,
      assigned_apify_account_id: apifyAccountId || null,
      scraper_actor_id: options.scraperActorId || 'apify/instagram-scraper',
      scraper_task_id: options.scraperTaskId || null,
      monitoring_frequency_hours: freqHours,
      max_batch_size: maxBatch,
      is_monitoring_enabled: true,
      is_backfill_enabled: false,
      total_reels_discovered: 0,
      created_at: nowIso,
      updated_at: nowIso,
    };

    await Repository.addInstagramSource(source);
    return source;
  }

  /**
   * Retrieves all configured sources with resolved Apify account details.
   */
  static async listSources(): Promise<InstagramSource[]> {
    return Repository.listInstagramSources();
  }

  /**
   * Updates monitoring frequency, batch size, or pause status.
   */
  static async updateSource(
    id: string,
    updates: Partial<InstagramSource>
  ): Promise<boolean> {
    return Repository.updateInstagramSource(id, updates);
  }

  /**
   * Deletes a source and unlinks its associated data.
   */
  static async deleteSource(id: string): Promise<boolean> {
    return Repository.deleteInstagramSource(id);
  }
}
