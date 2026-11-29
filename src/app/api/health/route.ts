import { NextResponse } from 'next/server';
import { Repository } from '@/server/db/repository';
import {
  isDriveConnected,
  isYouTubeConnected,
  isGoogleConnected,
} from '@/server/services/googleAuthService';
import { NO_STORE_HEADERS, sanitizeErrorMessage } from '@/lib/security';

export async function GET() {
  try {
    const automation = await Repository.getAutomationSettings();
    const profiles = await Repository.getMonitoredProfiles();
    const [driveConnected, youtubeConnected, googleConnected, integrations] = await Promise.all([
      isDriveConnected(),
      isYouTubeConnected(),
      isGoogleConnected(),
      Repository.getIntegrations(),
    ]);

    const uptime = process.uptime ? Math.round(process.uptime()) : 0;
    const memory = process.memoryUsage ? process.memoryUsage() : null;

    const isPassive =
      process.env.PASSIVE_STAGING_MODE === 'true' ||
      process.env.DISABLE_SCHEDULED_POLLING === 'true' ||
      process.env.ENVIRONMENT === 'staging' ||
      process.env.POLLING_INTERVAL_MINUTES === '0';

    return NextResponse.json(
      {
        status: 'healthy',
        version: '2.0.0',
        timestamp: new Date().toISOString(),
        runtime: {
          nodeVersion: process.version || 'serverless-edge',
          uptimeSeconds: uptime,
          memoryUsageMb: memory
            ? Math.round(memory.rss / (1024 * 1024))
            : 'N/A',
        },
        database: {
          mode: Repository.isD1Active() ? 'Cloudflare D1 (Bound)' : 'Local Development Store',
          connected: true,
        },
        monitoring: {
          totalProfiles: profiles.length,
          activeProfiles: profiles.filter((p) => p.status === 'ACTIVE').length,
          zeroOAuthMode: true,
        },
        integrations: {
          googleDriveConnected: integrations.google_drive.connected,
          youtubeConnected: integrations.youtube.connected,
          googleDriveTokensAvailable: driveConnected,
          youtubeTokensAvailable: youtubeConnected,
          googleOAuthTokensAvailable: googleConnected,
        },
        automation: {
          enabled: isPassive ? false : automation.is_enabled,
          isRunning: isPassive ? false : automation.is_running,
          lastSuccessfulCheck: automation.last_successful_check,
          pollingIntervalMinutes: isPassive ? 0 : automation.polling_interval_minutes,
        },
      },
      {
        headers: {
          ...NO_STORE_HEADERS,
          'X-Robots-Tag': 'noindex, nofollow',
        },
      }
    );
  } catch (error) {
    return NextResponse.json(
      {
        status: 'unhealthy',
        error: sanitizeErrorMessage(error, 'Health check failed.'),
        timestamp: new Date().toISOString(),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
