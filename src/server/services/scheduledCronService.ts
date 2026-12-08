import { Repository } from '../db/repository';
import { PipelineService } from './pipelineService';
import { runScheduledOAuthRenewalCheck } from './googleAuthService';
import { SequentialSchedulerService } from '../queue/SequentialSchedulerService';
import { DriveShortsSchedulerService } from '../queue/DriveShortsSchedulerService';
import { NewReelMonitorService } from './newReelMonitorService';
import { GlobalPublishingGateService } from './globalPublishingGateService';
import {
  AutomaticPipelineService,
  MasterReelsBridgeSummary,
  SchedulerTickSummary,
} from './automaticPipelineService';

export interface WorkerScheduledEvent {
  cron: string;
  type: string;
  scheduledTime: number;
}

export interface WorkerCronEnv {
  ENVIRONMENT?: string;
  PASSIVE_STAGING_MODE?: string;
  DISABLE_SCHEDULED_POLLING?: string;
  DISABLE_AUTOMATIC_UPLOADS?: string;
  ENABLE_STAGING_SCHEDULER_CRON?: string;
  ENABLE_DRIVE_SHORTS_SCHEDULER?: string;
  ENABLE_APIFY_MONITOR_CRON?: string;
  NEXT_PUBLIC_APP_URL?: string;
}

export interface ScheduledCronExecutionResult {
  executed: boolean;
  mode: 'HELD_GATE' | 'STAGING_PASSIVE' | 'PRODUCTION_ACTIVE';
  gateCode: string;
  bridgeSummary?: MasterReelsBridgeSummary;
  autoTick?: SchedulerTickSummary;
  apifyPollSummary?: Awaited<ReturnType<typeof NewReelMonitorService.runDueMonitoringPolls>>;
}

/**
 * Orchestrates Cloudflare Worker `scheduled()` cron execution across OAuth renewal checks,
 * global publishing gates, passive Staging guards, master_reels -> upload_jobs bridging,
 * automatic pipeline advancement, and due Apify source monitoring polls.
 */
export class ScheduledCronService {
  static async executeScheduledEvent(
    event: WorkerScheduledEvent,
    env: WorkerCronEnv = {},
    options?: {
      fetchFn?: typeof fetch;
    }
  ): Promise<ScheduledCronExecutionResult> {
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

    const enableApifyMonitorCron =
      env.ENABLE_APIFY_MONITOR_CRON === 'true' ||
      process.env.ENABLE_APIFY_MONITOR_CRON === 'true';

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
      return {
        executed: false,
        mode: 'HELD_GATE',
        gateCode: gate.code,
      };
    }

    if (isStagingPassive) {
      const disableAutoUploads =
        env.DISABLE_AUTOMATIC_UPLOADS === 'true' ||
        process.env.DISABLE_AUTOMATIC_UPLOADS === 'true';

      let autoTick: SchedulerTickSummary | undefined;
      if (!disableAutoUploads) {
        autoTick = await AutomaticPipelineService.processScheduledTick({ nowMs });
        console.log(
          `[Cloudflare Cron] Staging auto-pipeline tick (${cronExpr}): ${autoTick.status} (${autoTick.advancedCount} advanced, ${autoTick.completedCount} completed)`
        );
      }

      if (enableDriveShortsScheduler && !disableAutoUploads) {
        const driveResult = await DriveShortsSchedulerService.processSchedulerTick({ nowMs });
        console.log(
          `[Cloudflare Cron] Staging Drive Shorts tick (${cronExpr}): ${driveResult.status} (${driveResult.message})`
        );
        return {
          executed: true,
          mode: 'STAGING_PASSIVE',
          gateCode: gate.code,
          autoTick,
        };
      }

      if (enableStagingScheduler && cronExpr !== '*/30 * * * *' && !disableAutoUploads) {
        const schedulerResult = await SequentialSchedulerService.processBatchTick(undefined, { nowMs });
        console.log(
          `[Cloudflare Cron] Staging sequential tick (${cronExpr}): ${schedulerResult.status} (${schedulerResult.message})`
        );
        return {
          executed: true,
          mode: 'STAGING_PASSIVE',
          gateCode: gate.code,
          autoTick,
        };
      }

      console.log(
        `[Cloudflare Cron] Staging passive/safe-hold mode active; skipping live upload cron "${cronExpr}".`
      );
      return {
        executed: false,
        mode: 'STAGING_PASSIVE',
        gateCode: gate.code,
        autoTick,
      };
    }

    // Production / Active Environment scheduled execution:
    // 1. Bridge eligible NEW_REEL_MONITOR master_reels rows -> upload_jobs (bounded, fail-closed rights)
    const automation = await Repository.getAutomationSettings();
    let bridgeSummary: MasterReelsBridgeSummary | undefined;
    if (automation.is_enabled) {
      bridgeSummary = await AutomaticPipelineService.bridgeNewMasterReelsToJobs({ nowMs });
      if (bridgeSummary.bridgedCount > 0) {
        console.log(
          `[Cloudflare Cron] Bridged ${bridgeSummary.bridgedCount} master_reels row(s) into upload_jobs.`
        );
      }
    }

    // 2. Advance queued/bridged/retryable upload_jobs via single AutomaticPipelineService path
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

    // 3. Restrict legacy batch/profile sync publishing strictly to dedicated slot triggers (never */30 * * * *)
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

    // 4. Execute due Apify Instagram source monitoring polls (respecting frequency & backoff)
    let apifyPollSummary: Awaited<ReturnType<typeof NewReelMonitorService.runDueMonitoringPolls>> | undefined;
    if (enableApifyMonitorCron && automation.is_enabled) {
      console.log(`[Cloudflare Cron] Checking due Apify Instagram Sources monitoring polls...`);
      apifyPollSummary = await NewReelMonitorService.runDueMonitoringPolls({
        webhookBaseUrl: env.NEXT_PUBLIC_APP_URL || process.env.NEXT_PUBLIC_APP_URL,
        fetchFn: options?.fetchFn,
        nowMs,
      });
      console.log(
        `[Cloudflare Cron] Apify due-poll summary: evaluated=${apifyPollSummary.sourcesEvaluated}, triggered=${apifyPollSummary.triggered}, skipped=${apifyPollSummary.skippedPausedOrRecent}, failed=${apifyPollSummary.failed}`
      );
    }

    return {
      executed: true,
      mode: 'PRODUCTION_ACTIVE',
      gateCode: gate.code,
      bridgeSummary,
      autoTick,
      apifyPollSummary,
    };
  }
}
