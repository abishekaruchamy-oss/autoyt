import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApi } from '@/lib/auth';
import { NO_STORE_HEADERS, sanitizeErrorMessage, sanitizeUploadJobForApi } from '@/lib/security';
import { Repository } from '@/server/db/repository';
import { evaluatePerReelRights } from '@/server/services/rightsPolicyService';

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ shortcode: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { shortcode } = await context.params;
    const clean = shortcode.trim();
    const [job, masterReel] = await Promise.all([
      Repository.getUploadJobByShortcode(clean),
      Repository.getMasterReelByShortcode(clean),
    ]);

    if (!job && !masterReel) {
      return NextResponse.json(
        { success: false, error: `Reel #${clean} not found.` },
        { status: 404, headers: NO_STORE_HEADERS }
      );
    }

    const evaluation = evaluatePerReelRights(job || masterReel);
    return NextResponse.json(
      {
        success: true,
        shortcode: clean,
        rights: {
          allowed: evaluation.allowed,
          status: evaluation.effectiveStatus,
          code: evaluation.code,
          reason: evaluation.reason,
          decidedAt: job?.rights_decided_at || masterReel?.rights_decided_at || null,
          operatorIdentity:
            job?.rights_operator_identity || masterReel?.rights_operator_identity || null,
          evidence: job?.rights_evidence || masterReel?.rights_evidence || null,
        },
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to inspect Reel rights state.') },
      { status: 500, headers: NO_STORE_HEADERS }
    );
  }
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ shortcode: string }> }
) {
  const authError = requireAdminApi(request);
  if (authError) return authError;

  try {
    const { shortcode } = await context.params;
    const body = (await request.json()) as {
      decision?: 'RIGHTS_CONFIRMED' | 'RIGHTS_REJECTED';
      operatorIdentity?: string;
      evidence?: string;
      jobId?: string;
    };

    if (body.decision !== 'RIGHTS_CONFIRMED' && body.decision !== 'RIGHTS_REJECTED') {
      return NextResponse.json(
        {
          success: false,
          error: "decision must be 'RIGHTS_CONFIRMED' or 'RIGHTS_REJECTED'.",
        },
        { status: 400, headers: NO_STORE_HEADERS }
      );
    }

    const result = await Repository.setReelRightsDecision({
      shortcode: shortcode.trim(),
      jobId: body.jobId,
      decision: body.decision,
      operatorIdentity: body.operatorIdentity || 'operator-admin',
      evidence: body.evidence || '',
    });

    return NextResponse.json(
      {
        success: true,
        shortcode: shortcode.trim(),
        decision: result.decision,
        decidedAt: result.decidedAt,
        operatorIdentity: result.operatorIdentity,
        evidence: result.evidence,
        job: result.updatedJob ? sanitizeUploadJobForApi(result.updatedJob) : null,
        masterReel: result.updatedMasterReel,
      },
      { headers: NO_STORE_HEADERS }
    );
  } catch (error) {
    return NextResponse.json(
      { success: false, error: sanitizeErrorMessage(error, 'Failed to record Reel rights decision.') },
      { status: 400, headers: NO_STORE_HEADERS }
    );
  }
}
