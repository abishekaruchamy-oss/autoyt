import {
  PerReelRightsStatus,
  SourceAuthorization,
  SourceAuthorizationMethod,
  SourceAuthorizationScope,
} from '@/types';

export interface ReelRightsRecord {
  rights_confirmed?: boolean | null;
  rights_status?: PerReelRightsStatus | null;
  rights_decided_at?: string | null;
  rights_operator_identity?: string | null;
  rights_evidence?: string | null;
}

const SYNTHETIC_RIGHTS_EVIDENCE_PATTERNS: RegExp[] = [
  /^Historical pre-0020\b/i,
  /\bhistorical-migration-0020\b/i,
  /\bstanding(?:\s+operator)?\s+(?:content[- ])?rights\s+declaration\b/i,
  /\baccount-wide\s+rights\b/i,
];

/**
 * Returns true if a stored rights evidence string or operator identity represents
 * synthetic migration data or an account-wide standing declaration rather than
 * verifiable per-Reel operator confirmation.
 */
export function isSyntheticOrStandingRightsEvidence(
  evidence?: string | null,
  operatorIdentity?: string | null
): boolean {
  if (operatorIdentity && operatorIdentity.trim() === 'historical-migration-0020') {
    return true;
  }
  const trimmed = typeof evidence === 'string' ? evidence.trim() : '';
  if (!trimmed) {
    return false;
  }
  return SYNTHETIC_RIGHTS_EVIDENCE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export interface RightsEvaluationResult {
  allowed: boolean;
  effectiveStatus: PerReelRightsStatus;
  code:
    | 'RIGHTS_CONFIRMED'
    | 'PENDING_RIGHTS_REVIEW'
    | 'RIGHTS_REJECTED'
    | 'MISSING_RIGHTS_EVIDENCE';
  reason: string;
}

/**
 * Evaluates whether a specific Reel / job has explicit per-Reel publishing rights approval.
 * A standing operator declaration or synthetic migration text never substitutes for per-Reel confirmation.
 */
export function evaluatePerReelRights(
  record: ReelRightsRecord | null | undefined,
  options: { requireEvidence?: boolean } = {}
): RightsEvaluationResult {
  if (!record) {
    return {
      allowed: false,
      effectiveStatus: 'PENDING_RIGHTS_REVIEW',
      code: 'PENDING_RIGHTS_REVIEW',
      reason: 'Per-Reel rights confirmation is missing (PENDING_RIGHTS_REVIEW).',
    };
  }

  const rawStatus = record.rights_status;
  if (rawStatus === 'RIGHTS_REJECTED') {
    return {
      allowed: false,
      effectiveStatus: 'RIGHTS_REJECTED',
      code: 'RIGHTS_REJECTED',
      reason: 'Publishing blocked: per-Reel content rights were explicitly rejected (RIGHTS_REJECTED).',
    };
  }

  if (rawStatus === 'PENDING_RIGHTS_REVIEW') {
    return {
      allowed: false,
      effectiveStatus: 'PENDING_RIGHTS_REVIEW',
      code: 'PENDING_RIGHTS_REVIEW',
      reason: 'Publishing blocked: Reel is awaiting explicit per-Reel rights review (PENDING_RIGHTS_REVIEW).',
    };
  }

  if (rawStatus !== 'RIGHTS_CONFIRMED' || !record.rights_confirmed) {
    return {
      allowed: false,
      effectiveStatus: 'PENDING_RIGHTS_REVIEW',
      code: 'PENDING_RIGHTS_REVIEW',
      reason: 'Publishing blocked: explicit per-Reel rights confirmation (RIGHTS_CONFIRMED) is required.',
    };
  }

  if (isSyntheticOrStandingRightsEvidence(record.rights_evidence, record.rights_operator_identity)) {
    return {
      allowed: false,
      effectiveStatus: 'PENDING_RIGHTS_REVIEW',
      code: 'MISSING_RIGHTS_EVIDENCE',
      reason:
        'Publishing blocked: synthetic historical or standing-declaration text is not valid per-Reel rights evidence. Fresh per-Reel confirmation is required.',
    };
  }

  const requireEvidence = options.requireEvidence ?? true;
  const trimmedEvidence =
    typeof record.rights_evidence === 'string' ? record.rights_evidence.trim() : '';

  if (requireEvidence && !trimmedEvidence) {
    return {
      allowed: false,
      effectiveStatus: 'PENDING_RIGHTS_REVIEW',
      code: 'MISSING_RIGHTS_EVIDENCE',
      reason:
        'Publishing blocked: per-Reel rights approval is missing documented ownership or permission evidence.',
    };
  }

  return {
    allowed: true,
    effectiveStatus: 'RIGHTS_CONFIRMED',
    code: 'RIGHTS_CONFIRMED',
    reason: trimmedEvidence
      ? `Explicit per-Reel rights confirmed (${trimmedEvidence}).`
      : 'Explicit per-Reel rights confirmed.',
  };
}

/**
 * Validates that an operator decision transition is explicit and backed by evidence on approval.
 */
export function buildPerReelRightsDecisionUpdate(input: {
  decision: 'RIGHTS_CONFIRMED' | 'RIGHTS_REJECTED';
  operatorIdentity: string;
  evidence: string;
  decidedAt?: string;
}): {
  rights_confirmed: boolean;
  rights_status: PerReelRightsStatus;
  rights_decided_at: string;
  rights_operator_identity: string;
  rights_evidence: string;
} {
  const operator = input.operatorIdentity.trim() || 'operator-admin';
  const evidence = input.evidence.trim();
  if (!evidence) {
    throw new Error(
      'Compliance requirement: rights_evidence reference or ownership note is required for a per-Reel rights decision.'
    );
  }
  if (isSyntheticOrStandingRightsEvidence(evidence, operator)) {
    throw new Error(
      'Compliance requirement: synthetic historical labels or standing declarations cannot be used as per-Reel rights evidence.'
    );
  }

  const decidedAt = input.decidedAt || new Date().toISOString();
  const isConfirmed = input.decision === 'RIGHTS_CONFIRMED';
  return {
    rights_confirmed: isConfirmed,
    rights_status: isConfirmed ? 'RIGHTS_CONFIRMED' : 'RIGHTS_REJECTED',
    rights_decided_at: decidedAt,
    rights_operator_identity: operator,
    rights_evidence: evidence,
  };
}

const RESERVED_IG_SEGMENTS = new Set([
  'reel',
  'reels',
  'p',
  'tv',
  'stories',
  'explore',
  'accounts',
  'creator',
  'all',
  'any',
  'unknown',
]);

/**
 * Normalizes a creator handle or Instagram profile URL into a strict lowercase source handle.
 * Explicitly rejects wildcards (`*`, `all`, `any`), reserved IG routes, and ambiguous placeholders.
 */
export function normalizeSourceHandle(input?: string | null): string | null {
  if (!input || typeof input !== 'string') return null;
  let candidate = input.trim();
  if (!candidate || candidate.includes('*')) return null;

  if (candidate.includes('://') || candidate.toLowerCase().includes('instagram.com') || candidate.toLowerCase().includes('instagr.am')) {
    try {
      const parsed = new URL(candidate.includes('://') ? candidate : `https://${candidate}`);
      const segments = parsed.pathname.split('/').filter(Boolean);
      if (segments.length === 0) return null;
      candidate = segments[0];
    } catch {
      return null;
    }
  }

  candidate = candidate.replace(/^@+/, '').toLowerCase().trim();
  if (!candidate || RESERVED_IG_SEGMENTS.has(candidate)) {
    return null;
  }
  if (!/^[a-z0-9._]{1,30}$/.test(candidate)) {
    return null;
  }
  return candidate;
}

export interface SourceAuthorizationEvaluation {
  authorized: boolean;
  code:
    | 'AUTHORIZED_SOURCE'
    | 'AUTHORIZATION_MISSING'
    | 'AUTHORIZATION_REVOKED'
    | 'AUTHORIZATION_EXPIRED'
    | 'AUTHORIZATION_AMBIGUOUS';
  matchedAuthorization: SourceAuthorization | null;
  reason: string;
}

export function validateSourceAuthorizationInput(input: {
  sourceHandleOrUrl: string;
  sourceId?: string | null;
  profileUrl?: string | null;
  authorizationScope: SourceAuthorizationScope;
  authorizationMethod: SourceAuthorizationMethod;
  operatorIdentity: string;
  auditEvidence: string;
  expiresAt?: string | null;
}): {
  source_handle: string;
  source_id: string | null;
  profile_url: string;
  authorization_scope: SourceAuthorizationScope;
  authorization_method: SourceAuthorizationMethod;
  operator_identity: string;
  audit_evidence: string;
  expires_at: string | null;
} {
  const handle = normalizeSourceHandle(input.sourceHandleOrUrl);
  if (!handle) {
    throw new Error(
      'Valid creator/source handle or Instagram profile URL is required. Wildcards and blanket cross-account grants are not allowed.'
    );
  }
  const evidence = input.auditEvidence?.trim() || '';
  if (!evidence) {
    throw new Error('Audit evidence / agreement reference is required when authorizing a source.');
  }
  if (isSyntheticOrStandingRightsEvidence(evidence, input.operatorIdentity)) {
    throw new Error(
      'Synthetic historical placeholders or generic standing declaration text cannot be used as source authorization evidence.'
    );
  }
  const operator = input.operatorIdentity?.trim() || 'operator-admin';
  const profileUrl =
    input.profileUrl?.trim() && /^https?:\/\//i.test(input.profileUrl.trim())
      ? input.profileUrl.trim()
      : `https://www.instagram.com/${handle}/`;

  let expiresAt: string | null = null;
  if (input.expiresAt && input.expiresAt.trim()) {
    const parsedMs = Date.parse(input.expiresAt.trim());
    if (!Number.isFinite(parsedMs)) {
      throw new Error('Invalid expires_at timestamp for source authorization.');
    }
    expiresAt = new Date(parsedMs).toISOString();
  }

  return {
    source_handle: handle,
    source_id: input.sourceId?.trim() || null,
    profile_url: profileUrl,
    authorization_scope: input.authorizationScope,
    authorization_method: input.authorizationMethod,
    operator_identity: operator,
    audit_evidence: evidence,
    expires_at: expiresAt,
  };
}

/**
 * Evaluates whether a Reel/source matches an ACTIVE, non-expired, non-ambiguous scoped source authorization.
 */
export function evaluateSourceAuthorizationMatch(params: {
  authorizations: SourceAuthorization[];
  handle?: string | null;
  sourceId?: string | null;
  nowMs?: number;
}): SourceAuthorizationEvaluation {
  const nowMs = params.nowMs ?? Date.now();
  const normalizedHandle = normalizeSourceHandle(params.handle);
  const cleanSourceId = params.sourceId?.trim() || null;

  if (!normalizedHandle && !cleanSourceId) {
    return {
      authorized: false,
      code: 'AUTHORIZATION_MISSING',
      matchedAuthorization: null,
      reason: 'Source identity could not be resolved to an authorized creator handle; holding for review.',
    };
  }

  const candidates = params.authorizations.filter((auth) => {
    const authHandle = normalizeSourceHandle(auth.source_handle);
    if (!authHandle) return false;
    const handleMatch = Boolean(normalizedHandle && authHandle === normalizedHandle);
    const idMatch = Boolean(cleanSourceId && auth.source_id && auth.source_id.trim() === cleanSourceId);
    return handleMatch || idMatch;
  });

  if (candidates.length === 0) {
    return {
      authorized: false,
      code: 'AUTHORIZATION_MISSING',
      matchedAuthorization: null,
      reason: `Source @${normalizedHandle || cleanSourceId} does not have an active rights authorization; held in WAITING_FOR_AUTHORIZATION.`,
    };
  }

  const activeValid: SourceAuthorization[] = [];
  let sawRevoked = false;
  let sawExpired = false;
  let latestRevokedOrExpired: SourceAuthorization | null = null;

  for (const auth of candidates) {
    if (auth.status === 'REVOKED' || auth.revoked_at) {
      sawRevoked = true;
      latestRevokedOrExpired = auth;
      continue;
    }
    if (auth.expires_at) {
      const expMs = Date.parse(auth.expires_at);
      if (Number.isFinite(expMs) && expMs <= nowMs) {
        sawExpired = true;
        latestRevokedOrExpired = auth;
        continue;
      }
    }
    if (
      !auth.audit_evidence?.trim() ||
      isSyntheticOrStandingRightsEvidence(auth.audit_evidence, auth.operator_identity)
    ) {
      continue;
    }
    activeValid.push(auth);
  }

  if (activeValid.length > 1) {
    // Multiple conflicting active grants with distinct scopes/operators = ambiguous unless identical handle+scope
    const distinctKeys = new Set(
      activeValid.map((a) => `${normalizeSourceHandle(a.source_handle)}:${a.authorization_scope}:${a.authorization_method}`)
    );
    if (distinctKeys.size > 1) {
      return {
        authorized: false,
        code: 'AUTHORIZATION_AMBIGUOUS',
        matchedAuthorization: activeValid[0],
        reason: `Multiple conflicting active source authorizations found for @${normalizedHandle || cleanSourceId}; held for manual review.`,
      };
    }
  }

  if (activeValid.length >= 1) {
    const chosen = [...activeValid].sort(
      (a, b) => Date.parse(b.updated_at || b.created_at) - Date.parse(a.updated_at || a.created_at)
    )[0];
    return {
      authorized: true,
      code: 'AUTHORIZED_SOURCE',
      matchedAuthorization: chosen,
      reason: `Matched ACTIVE source authorization ${chosen.id} (@${chosen.source_handle}, ${chosen.authorization_method}).`,
    };
  }

  if (sawRevoked) {
    return {
      authorized: false,
      code: 'AUTHORIZATION_REVOKED',
      matchedAuthorization: latestRevokedOrExpired,
      reason: `Source authorization for @${normalizedHandle || cleanSourceId} was revoked; held in WAITING_FOR_AUTHORIZATION.`,
    };
  }

  if (sawExpired) {
    return {
      authorized: false,
      code: 'AUTHORIZATION_EXPIRED',
      matchedAuthorization: latestRevokedOrExpired,
      reason: `Source authorization for @${normalizedHandle || cleanSourceId} has expired; renewal required.`,
    };
  }

  return {
    authorized: false,
    code: 'AUTHORIZATION_MISSING',
    matchedAuthorization: null,
    reason: `No valid active source authorization found for @${normalizedHandle || cleanSourceId}.`,
  };
}

export function buildSourceAuthorizedRightsDecision(
  auth: SourceAuthorization,
  shortcode: string,
  decidedAt?: string
): {
  rights_confirmed: boolean;
  rights_status: PerReelRightsStatus;
  rights_decided_at: string;
  rights_operator_identity: string;
  rights_evidence: string;
  source_authorization_id: string;
} {
  return {
    rights_confirmed: true,
    rights_status: 'RIGHTS_CONFIRMED',
    rights_decided_at: decidedAt || new Date().toISOString(),
    rights_operator_identity: auth.operator_identity,
    rights_evidence: `Scoped source authorization [${auth.id}] (${auth.authorization_method}, scope=${auth.authorization_scope}, @${auth.source_handle}) verified for Reel #${shortcode}: ${auth.audit_evidence}`,
    source_authorization_id: auth.id,
  };
}

const ELIGIBLE_PENDING_AUTH_STATUSES = new Set([
  'WAITING_FOR_AUTHORIZATION',
  'SUBMITTED',
  'RECEIVED',
  'VALIDATING_URL',
  'CHECKING_RIGHTS_POLICY',
  'MEDIA_AVAILABLE',
  'STORED_IN_DRIVE',
  'QUEUED_FOR_UPLOAD',
]);

/**
 * Guards source-authorization approval so previously completed, permanently failed,
 * already uploaded, or registry-published jobs are NEVER reopened or rewritten.
 */
export function isJobEligibleForAuthorizationApproval(
  job: {
    status: string;
    rights_status?: string | null;
    rights_confirmed?: boolean | null;
    youtube_video_id?: string | null;
    completed_at?: string | null;
  },
  options?: {
    hasRegistryPublication?: boolean;
  }
): { eligible: boolean; reason: string } {
  if (job.status === 'COMPLETED') {
    return { eligible: false, reason: 'Completed job cannot be reopened or modified by source authorization approval.' };
  }
  if (job.status === 'PERMANENTLY_FAILED' || job.status === 'FAILED') {
    return { eligible: false, reason: `Job in ${job.status} cannot be automatically reopened by authorization approval.` };
  }
  if (job.rights_status === 'RIGHTS_REJECTED') {
    return { eligible: false, reason: 'Job with RIGHTS_REJECTED cannot be approved automatically.' };
  }
  if (typeof job.youtube_video_id === 'string' && job.youtube_video_id.trim().length > 0) {
    return { eligible: false, reason: 'Job already has a published YouTube video ID and cannot be reopened.' };
  }
  if (job.completed_at) {
    return { eligible: false, reason: 'Job already has a completion timestamp and cannot be reopened.' };
  }
  if (options?.hasRegistryPublication) {
    return { eligible: false, reason: 'Reel already has a completed upload registry record and cannot be reopened.' };
  }
  if (job.status === 'RIGHTS_VALIDATED' && job.rights_confirmed && job.rights_status === 'RIGHTS_CONFIRMED') {
    return { eligible: false, reason: 'Job rights are already validated (idempotent no-op).' };
  }
  if (
    job.status === 'WAITING_FOR_AUTHORIZATION' ||
    (job.rights_status === 'PENDING_RIGHTS_REVIEW' && ELIGIBLE_PENDING_AUTH_STATUSES.has(job.status))
  ) {
    return { eligible: true, reason: 'Job is non-terminal and awaiting source authorization.' };
  }
  return { eligible: false, reason: `Job status ${job.status} is not eligible for authorization approval.` };
}
