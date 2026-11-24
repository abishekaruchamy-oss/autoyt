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
    if (val.includes('instagram.com/')) {
      const match = val.match(/instagram\.com\/([a-zA-Z0-9._]+)/);
      if (match && match[1]) {
        val = match[1];
      }
    }
    return val.replace(/^@/, '').replace(/\/$/, '');
  }

  /**
   * Registers a new monitored Instagram source.
   */
  static async createSource(options: CreateInstagramSourceOptions): Promise<InstagramSource> {
    const username = this.cleanUsername(options.profileUrlOrUsername);
    if (!username || !/^[a-zA-Z0-9._]{1,30}$/.test(username)) {
      throw new Error(`Invalid Instagram username or profile URL: '${options.profileUrlOrUsername}'`);
    }

    const existing = await Repository.getInstagramSourceByUsername(username);
    if (existing) {
      return existing;
    }

    let apifyAccountId = options.assignedApifyAccountId;
    if (!apifyAccountId) {
      const defaultAccount = await Repository.getDefaultApifyAccount();
      apifyAccountId = defaultAccount?.id;
    }

    const nowIso = new Date().toISOString();
    const source: InstagramSource = {
      id: `source_${randomUUID()}`,
      profile_url: `https://www.instagram.com/${username}/`,
      username,
      display_name: `@${username}`,
      assigned_apify_account_id: apifyAccountId || null,
      scraper_actor_id: options.scraperActorId || 'apify/instagram-scraper',
      scraper_task_id: options.scraperTaskId || null,
      monitoring_frequency_hours: options.monitoringFrequencyHours || 6,
      max_batch_size: options.maxBatchSize || 100,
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
