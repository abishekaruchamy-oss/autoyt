import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage, sanitizeUploadJobForApi } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import {
  evaluateSourceAuthorizationMatch,
  buildSourceAuthorizedRightsDecision,
  isJobEligibleForAuthorizationApproval,
  normalizeSourceHandle,
} from '@/server/services/rightsPolicyService';
import { extractReelShortcode } from '@/server/media/MediaResolver';
import { AutomaticPipelineService } from '@/server/services/automaticPipelineService';
import { GlobalDuplicatePreventionService } from '@/server/services/globalDuplicatePreventionService';
import {
  SourceAuthorizationMethod,
  SourceAuthorizationScope,
} from '@/types';

const approvalLockByJobId = new Map<string, Promise<unknown>>();

async function withJobAuthorizationLock<T>(jobId: string, fn: () => Promise<T>): Promise<T> {
  const prev = approvalLockByJobId.get(jobId) || Promise.resolve();
  const run = prev.catch(() => undefined).then(fn);
  const tracked = run.finally(() => {
    if (approvalLockByJobId.get(jobId) === tracked) {
      approvalLockByJobId.delete(jobId);
    }
  });
  approvalLockByJobId.set(jobId, tracked);
  return run;
}

async function hasRegistryPublicationForShortcode(shortcode: string): Promise<boolean> {
  const [reg, dup] = await Promise.all([
    Repository.getUploadRegistryByShortcode(shortcode).catch(() => null),
    GlobalDuplicatePreventionService.checkGlobalDuplicate(shortcode).catch(() => null),
  ]);
  if (reg && (reg.publishing_status === 'PUBLISHED' || Boolean(reg.youtube_video_id))) {
    return true;
  }
  if (dup?.isDuplicate && dup.status === 'DUPLICATE_ALREADY_PUBLISHED') {
    return true;
  }
  return false;
}

const VALID_SCOPES = new Set<SourceAuthorizationScope>([
  'CREATOR_CATALOG',
  'EXPLICIT_SOURCE_HANDLE',
  'LICENSED_CATALOG',
]);

const VALID_METHODS = new Set<SourceAuthorizationMethod>([
  'CREATOR_OWNED_CHANNEL',
  'WRITTEN_CREATOR_AGREEMENT',
  'LICENSE_CONTRACT',
  'OPERATOR_ATTESTED_CATALOG_SCOPE',
]);

export async function GET(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const handleParam = searchParams.get('handle');
    const reelUrlParam = searchParams.get('reelUrl');

    const authorizations = await Repository.listSourceAuthorizations();

    let resolvedHandle = normalizeSourceHandle(handleParam);
    let matchedJobShortcode: string | null = null;
    if (!resolvedHandle && reelUrlParam) {
      const ext = extractReelShortcode(reelUrlParam);
      if (ext.isValid && ext.shortcode) {
        matchedJobShortcode = ext.shortcode;
        const [existingJob, existingMaster] = await Promise.all([
          Repository.getUploadJobByShortcode(ext.shortcode),
          Repository.getMasterReelByShortcode(ext.shortcode),
        ]);
        resolvedHandle =
          normalizeSourceHandle(existingJob?.account_username) ||
          normalizeSourceHandle(existingMaster?.source_username);
      }
    }

    const evaluation =
      resolvedHandle || handleParam || reelUrlParam
        ? evaluateSourceAuthorizationMatch({
            authorizations,
            handle: resolvedHandle,
          })
        : null;

    return NextResponse.json(
      {
        success: true,
        authorizations,
        lookup: evaluation
          ? {
              shortcode: matchedJobShortcode,
              handle: resolvedHandle,
              authorized: evaluation.authorized,
              code: evaluation.code,
              reason: evaluation.reason,
              matchedAuthorization: evaluation.matchedAuthorization,
            }
          : null,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Failed to load source authorizations.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json()) as {
      sourceHandleOrUrl?: string;
      sourceId?: string;
      profileUrl?: string;
      authorizationScope?: SourceAuthorizationScope;
      authorizationMethod?: SourceAuthorizationMethod;
      operatorIdentity?: string;
      auditEvidence?: string;
      expiresAt?: string;
      approveWaitingJobs?: boolean;
      autoAdvance?: boolean;
    };

    const scope: SourceAuthorizationScope =
      body.authorizationScope && VALID_SCOPES.has(body.authorizationScope)
        ? body.authorizationScope
        : 'CREATOR_CATALOG';
    const method: SourceAuthorizationMethod =
      body.authorizationMethod && VALID_METHODS.has(body.authorizationMethod)
        ? body.authorizationMethod
        : 'OPERATOR_ATTESTED_CATALOG_SCOPE';

    const saved = await Repository.upsertSourceAuthorization({
      sourceHandleOrUrl: body.sourceHandleOrUrl || '',
      sourceId: body.sourceId,
      profileUrl: body.profileUrl,
      authorizationScope: scope,
      authorizationMethod: method,
      operatorIdentity: body.operatorIdentity || 'operator-admin',
      auditEvidence: body.auditEvidence || '',
      expiresAt: body.expiresAt || null,
    });

    const approvedWaitingJobIds: string[] = [];
    if (body.approveWaitingJobs !== false) {
      const jobs = await Repository.getUploadJobs();
      const matchingHeld = jobs.filter(
        (j) =>
          normalizeSourceHandle(j.account_username) === saved.source_handle &&
          isJobEligibleForAuthorizationApproval(j).eligible
      );
      for (const heldJob of matchingHeld) {
        const updatedId = await withJobAuthorizationLock(heldJob.id, async () => {
          const freshJob = await Repository.getUploadJobById(heldJob.id);
          if (!freshJob) return null;
          const sc = freshJob.shortcode || freshJob.reel_id.replace(/^reel_/, '');
          const hasReg = await hasRegistryPublicationForShortcode(sc);
          if (!isJobEligibleForAuthorizationApproval(freshJob, { hasRegistryPublication: hasReg }).eligible) {
            return null;
          }
          const decision = buildSourceAuthorizedRightsDecision(saved, sc);
          await Repository.updateUploadJob(freshJob.id, {
            ...decision,
            status: 'RIGHTS_VALIDATED',
            error_details: null,
            last_error_code: null,
            last_error_message: null,
          });
          if (body.autoAdvance) {
            await AutomaticPipelineService.advanceJob(freshJob.id).catch(() => null);
          }
          return freshJob.id;
        });
        if (updatedId) {
          approvedWaitingJobIds.push(updatedId);
        }
      }
    }

    return NextResponse.json(
      {
        success: true,
        authorization: saved,
        approvedWaitingJobIds,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    const msg = sanitizeErrorMessage(error, 'Failed to save source authorization.');
    const status = /required|invalid|wildcards|evidence|standing|synthetic/i.test(msg) ? 400 : 500;
    return NextResponse.json(
      { success: false, error: msg },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}

export async function PATCH(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const body = (await request.json()) as {
      jobId?: string;
      action?: 'APPROVE_JOB_AND_SOURCE' | 'APPROVE_JOB_ONLY' | 'REJECT_JOB';
      sourceHandleOrUrl?: string;
      authorizationScope?: SourceAuthorizationScope;
      authorizationMethod?: SourceAuthorizationMethod;
      operatorIdentity?: string;
      auditEvidence?: string;
      autoAdvance?: boolean;
    };

    if (!body.jobId || !body.action) {
      return NextResponse.json(
        { success: false, error: 'jobId and action are required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const jobId = body.jobId;
    return await withJobAuthorizationLock(jobId, async () => {
      const job = await Repository.getUploadJobById(jobId);
      if (!job) {
        return NextResponse.json(
          { success: false, error: `Upload job ${jobId} not found.` },
          { status: 404, headers: NO_STORE_HEADERS }
        );
      }

      const shortcode = job.shortcode || job.reel_id.replace(/^reel_/, '');
      const hasReg = await hasRegistryPublicationForShortcode(shortcode);
      if (
        job.status === 'COMPLETED' ||
        job.status === 'PERMANENTLY_FAILED' ||
        (typeof job.youtube_video_id === 'string' && job.youtube_video_id.trim().length > 0) ||
        Boolean(job.completed_at) ||
        hasReg
      ) {
        return NextResponse.json(
          {
            success: false,
            error: `Job #${shortcode} (${job.status}) is already terminal or published and cannot be reopened or rewritten.`,
          },
          { status: 409, headers: NO_STORE_HEADERS }
        );
      }

      if (body.action !== 'REJECT_JOB') {
        const elig = isJobEligibleForAuthorizationApproval(job, { hasRegistryPublication: hasReg });
        if (!elig.eligible) {
          return NextResponse.json(
            { success: false, error: elig.reason },
            { status: 409, headers: NO_STORE_HEADERS }
          );
        }
      }

      const operator = body.operatorIdentity?.trim() || 'operator-admin';
      const evidence =
        body.auditEvidence?.trim() ||
        (body.action === 'REJECT_JOB'
          ? `Operator explicitly rejected Reel #${shortcode} content rights.`
          : `Operator approved authorization for Reel #${shortcode} (@${job.account_username}).`);

      if (body.action === 'REJECT_JOB') {
        const res = await Repository.setReelRightsDecision({
          jobId: job.id,
          shortcode,
          decision: 'RIGHTS_REJECTED',
          operatorIdentity: operator,
          evidence,
        });
        const rejectedJob = await Repository.updateUploadJob(job.id, {
          status: 'PERMANENTLY_FAILED',
          permanent_failure_reason: evidence,
          error_details: evidence,
        });
        return NextResponse.json(
          {
            success: true,
            action: body.action,
            job: sanitizeUploadJobForApi(rejectedJob || res.updatedJob || job),
          },
          { headers: NO_STORE_HEADERS }
        );
      }

      let sourceAuth = null;
      if (body.action === 'APPROVE_JOB_AND_SOURCE') {
        const handleInput = body.sourceHandleOrUrl || job.account_username;
        const scope: SourceAuthorizationScope =
          body.authorizationScope && VALID_SCOPES.has(body.authorizationScope)
            ? body.authorizationScope
            : 'CREATOR_CATALOG';
        const method: SourceAuthorizationMethod =
          body.authorizationMethod && VALID_METHODS.has(body.authorizationMethod)
            ? body.authorizationMethod
            : 'OPERATOR_ATTESTED_CATALOG_SCOPE';

        sourceAuth = await Repository.upsertSourceAuthorization({
          sourceHandleOrUrl: handleInput,
          authorizationScope: scope,
          authorizationMethod: method,
          operatorIdentity: operator,
          auditEvidence: evidence,
        });

        const decision = buildSourceAuthorizedRightsDecision(sourceAuth, shortcode);
        await Repository.updateUploadJob(job.id, {
          ...decision,
          status: 'RIGHTS_VALIDATED',
          error_details: null,
          last_error_code: null,
          last_error_message: null,
        });
      } else {
        await Repository.setReelRightsDecision({
          jobId: job.id,
          shortcode,
          decision: 'RIGHTS_CONFIRMED',
          operatorIdentity: operator,
          evidence,
        });
        await Repository.updateUploadJob(job.id, {
          status: 'RIGHTS_VALIDATED',
          error_details: null,
          last_error_code: null,
          last_error_message: null,
        });
      }

      let finalJob = (await Repository.getUploadJobById(job.id)) || job;
      let advanceResult = null;
      if (body.autoAdvance !== false) {
        advanceResult = await AutomaticPipelineService.advanceJob(job.id);
        finalJob = advanceResult.job;
      }

      return NextResponse.json(
        {
          success: true,
          action: body.action,
          authorization: sourceAuth,
          advanceAction: advanceResult?.action || null,
          message: advanceResult?.message || `Approved Reel #${shortcode}.`,
          job: sanitizeUploadJobForApi(finalJob),
        },
        { headers: NO_STORE_HEADERS }
      );
    });
  } catch (error) {
    const msg = sanitizeErrorMessage(error, 'Failed to process job authorization action.');
    const status = /required|invalid|wildcards|evidence|standing|synthetic/i.test(msg) ? 400 : 500;
    return NextResponse.json(
      { success: false, error: msg },
      { status, headers: NO_STORE_HEADERS }
    );
  }
}

export async function DELETE(request: NextRequest) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { searchParams } = new URL(request.url);
    const queryId = searchParams.get('id');
    const body = (await request.json().catch(() => ({}))) as {
      id?: string;
      reason?: string;
      operatorIdentity?: string;
    };
    const id = queryId || body.id;

    if (!id) {
      return NextResponse.json(
        { success: false, error: 'Authorization id is required.' },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const revoked = await Repository.revokeSourceAuthorization({
      id,
      operatorIdentity: body.operatorIdentity || 'operator-admin',
      reason: body.reason || 'Revoked by operator in Settings',
    });

    if (!revoked) {
      return NextResponse.json(
        { success: false, error: `Source authorization ${id} not found.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    return NextResponse.json(
      { success: true, authorization: revoked },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      {
        success: false,
        error: sanitizeErrorMessage(error, 'Failed to revoke source authorization.'),
      },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}
