import { PerReelRightsStatus } from '@/types';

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
