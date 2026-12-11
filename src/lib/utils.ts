/**
 * Formats bytes into human readable format (MB, GB, TB)
 */
export function formatBytes(bytes: number, decimals: number = 2): string {
  if (bytes === 0) return '0 Bytes';
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}

/**
 * Formats Apify USD spend/remaining amounts consistently across UI views (default 3 decimal places, e.g. $0.050).
 */
export function formatApifyUsd(amount?: number | null, digits: number = 3): string {
  const numeric = typeof amount === 'number' && Number.isFinite(amount) ? Math.max(0, amount) : 0;
  return `$${numeric.toFixed(digits)}`;
}

/**
 * Returns human readable relative time (e.g. "2 hours ago", "just now")
 */
export function formatRelativeTime(dateString: string | null): string {
  if (!dateString) return 'Never';
  const date = new Date(dateString);
  const now = new Date();
  const diffInSeconds = Math.floor((now.getTime() - date.getTime()) / 1000);

  if (diffInSeconds < 5) return 'Just now';
  if (diffInSeconds < 60) return `${diffInSeconds}s ago`;
  const minutes = Math.floor(diffInSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return date.toLocaleDateString();
}

/**
 * Formats an ISO timestamp strictly in Asia/Kolkata (IST) for OAuth grant & expiry displays.
 */
export function formatIstTimestamp(iso?: string | null): string {
  if (!iso) return 'Unknown';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return 'Unknown';
  return `${new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(ts))} IST`;
}

/**
 * Calculates days remaining until token expires
 */
export function getTokenExpiryInfo(expiresAtString: string): {
  daysRemaining: number;
  isExpired: boolean;
  isExpiringSoon: boolean;
  formatted: string;
} {
  const expiresAt = new Date(expiresAtString);
  const now = new Date();
  const diffMs = expiresAt.getTime() - now.getTime();
  const daysRemaining = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

  const isExpired = daysRemaining <= 0;
  const isExpiringSoon = daysRemaining > 0 && daysRemaining <= 7;

  let formatted = '';
  if (isExpired) {
    formatted = `Expired ${Math.abs(daysRemaining)}d ago`;
  } else if (daysRemaining === 1) {
    formatted = 'Expires tomorrow';
  } else {
    formatted = `${daysRemaining} days left`;
  }

  return {
    daysRemaining,
    isExpired,
    isExpiringSoon,
    formatted,
  };
}

/**
 * Returns color classes for account status badge
 */
export function getAccountStatusBadge(status: string): {
  bg: string;
  text: string;
  border: string;
  label: string;
} {
  switch (status) {
    case 'ACTIVE':
      return {
        bg: 'bg-emerald-500/10',
        text: 'text-emerald-400',
        border: 'border-emerald-500/20',
        label: 'Active',
      };
    case 'EXPIRED':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-400',
        border: 'border-amber-500/20',
        label: 'Token Expired',
      };
    case 'DISCONNECTED':
      return {
        bg: 'bg-zinc-500/10',
        text: 'text-zinc-400',
        border: 'border-zinc-500/20',
        label: 'Disconnected',
      };
    case 'ERROR':
    default:
      return {
        bg: 'bg-rose-500/10',
        text: 'text-rose-400',
        border: 'border-rose-500/20',
        label: 'Auth Error',
      };
  }
}

/**
 * Returns styling for job status badge
 */
export function getJobStatusBadge(status: string, errorDetails?: string | null): {
  bg: string;
  text: string;
  border: string;
  label: string;
} {
  // Phase 10: Inspect errorDetails for explicit status markers
  if (errorDetails) {
    if (errorDetails.includes('[AGE_RESTRICTED]') || /age-restricted/i.test(errorDetails)) {
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-400',
        border: 'border-amber-500/20',
        label: 'Age-Restricted (Meta)',
      };
    }
    if (errorDetails.includes('[LOGIN_GATED]') || /login gate|session authentication/i.test(errorDetails)) {
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-300',
        border: 'border-amber-500/20',
        label: 'Login-Gated',
      };
    }
    if (errorDetails.includes('[RATE_LIMITED]') || /rate limit|429/i.test(errorDetails)) {
      return {
        bg: 'bg-orange-500/10',
        text: 'text-orange-400',
        border: 'border-orange-500/20',
        label: 'Rate-Limited (429)',
      };
    }
    if (errorDetails.includes('[MEDIA_NOT_FOUND]') || /not found \(HTTP 404\)/i.test(errorDetails)) {
      return {
        bg: 'bg-zinc-500/10',
        text: 'text-zinc-400',
        border: 'border-zinc-500/20',
        label: 'Media Not Found (404)',
      };
    }
    if (errorDetails.includes('[RESOLVER_UNAVAILABLE]') || /circuit breaker/i.test(errorDetails)) {
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-400',
        border: 'border-purple-500/20',
        label: 'Resolver Unavailable',
      };
    }
  }

  switch (status) {
    case 'AGE_RESTRICTED':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-400',
        border: 'border-amber-500/20',
        label: 'Age-Restricted (Meta)',
      };
    case 'LOGIN_GATED':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-300',
        border: 'border-amber-500/20',
        label: 'Login-Gated',
      };
    case 'RATE_LIMITED':
      return {
        bg: 'bg-orange-500/10',
        text: 'text-orange-400',
        border: 'border-orange-500/20',
        label: 'Rate-Limited (429)',
      };
    case 'MEDIA_NOT_FOUND':
      return {
        bg: 'bg-zinc-500/10',
        text: 'text-zinc-400',
        border: 'border-zinc-500/20',
        label: 'Media Not Found (404)',
      };
    case 'RESOLVER_UNAVAILABLE':
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-400',
        border: 'border-purple-500/20',
        label: 'Resolver Unavailable',
      };
    case 'COMPLETED':
      return {
        bg: 'bg-emerald-500/10',
        text: 'text-emerald-400',
        border: 'border-emerald-500/20',
        label: 'Completed (Live on Shorts)',
      };
    case 'YOUTUBE_PROCESSING':
    case 'VERIFYING_YOUTUBE_PUBLICATION':
    case 'VERIFYING_UPLOAD':
      return {
        bg: 'bg-teal-500/10',
        text: 'text-teal-400',
        border: 'border-teal-500/20',
        label: 'YouTube Processing',
      };
    case 'UPLOADING':
    case 'UPLOADING_TO_YOUTUBE':
    case 'UPLOADING_YOUTUBE':
      return {
        bg: 'bg-blue-500/10',
        text: 'text-blue-400',
        border: 'border-blue-500/20',
        label: 'Uploading to YouTube',
      };
    case 'QUEUED_FOR_UPLOAD':
      return {
        bg: 'bg-indigo-500/10',
        text: 'text-indigo-300',
        border: 'border-indigo-500/20',
        label: 'Queued for Upload',
      };
    case 'METADATA_VALIDATED':
      return {
        bg: 'bg-cyan-500/10',
        text: 'text-cyan-300',
        border: 'border-cyan-500/20',
        label: 'Metadata Validated',
      };
    case 'PREPARING_YOUTUBE_METADATA':
      return {
        bg: 'bg-blue-500/10',
        text: 'text-blue-300',
        border: 'border-blue-500/20',
        label: 'Generating AI Metadata',
      };
    case 'DRIVE_ARCHIVED':
    case 'STORED_IN_DRIVE':
    case 'STORED_DRIVE':
      return {
        bg: 'bg-cyan-500/10',
        text: 'text-cyan-400',
        border: 'border-cyan-500/20',
        label: 'Archived in Drive',
      };
    case 'VERIFYING_DRIVE_ARCHIVE':
      return {
        bg: 'bg-cyan-500/10',
        text: 'text-cyan-300',
        border: 'border-cyan-500/20',
        label: 'Verifying Drive Archive',
      };
    case 'ARCHIVING_TO_DRIVE':
      return {
        bg: 'bg-indigo-500/10',
        text: 'text-indigo-400',
        border: 'border-indigo-500/20',
        label: 'Archiving to Drive',
      };
    case 'MEDIA_RETRIEVED':
    case 'MEDIA_AVAILABLE':
      return {
        bg: 'bg-emerald-500/10',
        text: 'text-emerald-300',
        border: 'border-emerald-500/20',
        label: 'Media Retrieved',
      };
    case 'RIGHTS_VALIDATED':
      return {
        bg: 'bg-emerald-500/10',
        text: 'text-emerald-300',
        border: 'border-emerald-500/20',
        label: 'Rights Validated',
      };
    case 'WAITING_FOR_AUTHORIZATION':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-300',
        border: 'border-amber-500/25',
        label: 'Authorization Required',
      };
    case 'FAILED_RETRYING':
    case 'RETRYING':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-400',
        border: 'border-amber-500/20',
        label: 'Failed (Auto-Retrying)',
      };
    case 'PERMANENTLY_FAILED':
      return {
        bg: 'bg-rose-500/10',
        text: 'text-rose-400',
        border: 'border-rose-500/25',
        label: 'Permanently Failed',
      };
    case 'VALIDATING_MEDIA':
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-300',
        border: 'border-purple-500/20',
        label: 'Validating MP4 Stream',
      };
    case 'WAITING_FOR_AUTHORIZED_MEDIA':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-400',
        border: 'border-amber-500/20',
        label: 'Waiting for Media Stream',
      };
    case 'RESOLVING_MEDIA':
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-400',
        border: 'border-purple-500/20',
        label: 'Resolving Media',
      };
    case 'RESOLVING_CREATOR':
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-300',
        border: 'border-purple-500/20',
        label: 'Resolving Creator',
      };
    case 'CHECKING_RIGHTS_POLICY':
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-300',
        border: 'border-purple-500/20',
        label: 'Checking Rights Policy',
      };
    case 'VALIDATING_URL':
    case 'VALIDATING':
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-300',
        border: 'border-purple-500/20',
        label: 'Validating URL',
      };
    case 'RECEIVED':
    case 'SUBMITTED':
      return {
        bg: 'bg-zinc-500/10',
        text: 'text-zinc-300',
        border: 'border-zinc-500/20',
        label: 'Received',
      };
    case 'DOWNLOADING':
      return {
        bg: 'bg-indigo-500/10',
        text: 'text-indigo-400',
        border: 'border-indigo-500/20',
        label: 'Downloading Reel',
      };
    case 'DETECTED':
      return {
        bg: 'bg-purple-500/10',
        text: 'text-purple-400',
        border: 'border-purple-500/20',
        label: 'Reel Detected',
      };
    case 'AMBIGUOUS_UPLOAD':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-400',
        border: 'border-amber-500/20',
        label: 'Ambiguous (Reconciliation Required)',
      };
    case 'FAILED':
    default:
      return {
        bg: 'bg-rose-500/10',
        text: 'text-rose-400',
        border: 'border-rose-500/20',
        label: 'Failed',
      };
  }
}

/**
 * Translates internal provider, rights, budget, and pipeline error codes into clear,
 * operator-friendly summaries and concrete recovery actions.
 */
export function formatHumanReadableJobError(raw?: string | null): {
  summary: string;
  recoveryAction: string | null;
} {
  if (!raw || !raw.trim()) {
    return { summary: '', recoveryAction: null };
  }
  const msg = raw.trim().replace(/(https?:\/\/[^\s?#]+)\?[^\s]+/gi, '$1');
  const lower = msg.toLowerCase();

  if (lower.includes('apify_budget_exhausted')) {
    return {
      summary: 'Monthly Apify $5.00 fallback budget limit reached; no additional paid extraction was run.',
      recoveryAction: 'Wait for monthly reset or supply an authorized direct MP4 URL / Drive File ID in Advanced Settings.',
    };
  }
  if (
    msg.includes('[ACCESS_RESTRICTED]') ||
    msg.includes('[AGE_RESTRICTED]') ||
    lower.includes('age-restricted') ||
    lower.includes('restricted access, only partial data')
  ) {
    return {
      summary: 'Instagram restricted automated access to this Reel (age-restricted or gated content).',
      recoveryAction:
        'Upload or provide an authorized direct MP4 stream URL or Google Drive File ID via Advanced Settings.',
    };
  }
  if (msg.includes('[LOGIN_GATED]') || lower.includes('login gate') || lower.includes('session authentication') || lower.includes('redirected unauthenticated')) {
    return {
      summary:
        'Instagram redirected unauthenticated direct retrieval to a login screen (this reflects direct-access gating, not account privacy).',
      recoveryAction:
        'Retry with Automatic (Apify fallback within $5/mo budget) or provide an authorized video file via Advanced Settings.',
    };
  }
  if (msg.includes('[RATE_LIMITED]') || lower.includes('429') || lower.includes('rate limit')) {
    return {
      summary: 'Instagram temporarily rate-limited direct requests from this edge IP.',
      recoveryAction: 'Automatic backoff is active; retry after the cooldown window or let Apify fallback handle retrieval.',
    };
  }
  if (msg.includes('[MISSING_AUDIO_TRACK]') || lower.includes('without an audio track')) {
    return {
      summary: 'Retrieved video stream is missing an audio track and was held to prevent silent YouTube Shorts uploads.',
      recoveryAction: 'Click Recover to fetch a complete audio+video stream or supply an authorized muxed MP4.',
    };
  }
  if (msg.includes('[AI_METADATA_HOLD]') || msg.includes('[AI_METADATA_REQUIRED]') || lower.includes('originality validation failed')) {
    const cleaned = msg.replace(/^(?:\[[A-Z0-9_ :.-]+\]\s*)+/i, '');
    return {
      summary: cleaned || 'YouTube upload is held until Gemini generates and validates original video metadata.',
      recoveryAction: 'Open Preview & Publish -> Regenerate Metadata so Gemini analyzes the Drive video.',
    };
  }
  if (
    lower.includes('waiting_for_authorization') ||
    lower.includes('does not have an active rights authorization') ||
    lower.includes('authorization') && lower.includes('revoked') ||
    lower.includes('authorization') && lower.includes('expired')
  ) {
    return {
      summary: msg.replace(/^(?:\[[A-Z0-9_ :.-]+\]\s*)+/i, ''),
      recoveryAction: 'Authorize this source once in Settings or click Approve Source below.',
    };
  }
  if (lower.includes('pending_rights_review') || lower.includes('rights_rejected') || lower.includes('rights confirmation')) {
    return {
      summary: msg.replace(/^(?:\[[A-Z0-9_ :.-]+\]\s*)+/i, '').replace(/^Compliance (?:block|requirement):\s*/i, ''),
      recoveryAction: 'Authorize the creator source in Settings or approve this specific Reel.',
    };
  }
  if (lower.includes('publishing schedule is currently paused')) {
    return {
      summary: 'Scheduled auto-publishing is paused; this Reel is safely prepared without publishing to YouTube.',
      recoveryAction: 'Open Preview & Publish to review the Drive video and AI metadata, or authorize a manual Publish Now.',
    };
  }
  if (msg.includes('MANUAL_PUBLISH_AUTHORIZATION_REQUIRED')) {
    return {
      summary: 'Manual Publish Now lock is currently OFF (safe default).',
      recoveryAction: 'Temporarily unlock Manual Publish Authorization in Automation Controls when ready for one upload.',
    };
  }

  const stripped = msg
    .replace(/^(?:\[[^\]]+\]\s*)+/, '')
    .replace(/\bLOGIN_GATED\b/g, 'Instagram login gate')
    .replace(/\bRATE_LIMITED\b/g, 'Instagram rate limit')
    .replace(/\bTRANSIENT_ERROR\b/g, 'temporary upstream error')
    .replace(/\bMEDIA_NOT_FOUND\b/g, 'media not found');

  return {
    summary: stripped || 'Processing paused or failed; inspect diagnostics or retry recovery.',
    recoveryAction: null,
  };
}

export function formatAcquisitionStatusLabel(status?: string | null): string {
  switch (status) {
    case 'MEDIA_ARCHIVED_AND_PUBLISHED':
    case 'PUBLISHED_FROM_DRIVE_FIFO':
      return 'Published';
    case 'ARCHIVED_IN_DRIVE_READY_FOR_PUBLISH':
    case 'ARCHIVED_IN_DRIVE_FIFO':
      return 'Saved in Drive';
    case 'MEDIA_AVAILABLE_PAUSED_HOLD':
      return 'Media Ready (Paused)';
    case 'ACQUISITION_FAILED':
    case 'DRIVE_FIFO_FAILED':
      return 'Retrieval Failed';
    case 'WAITING_FOR_MEDIA_URL':
      return 'Awaiting Media';
    case 'CATALOG_BACKLOG_QUEUED':
      return 'Awaiting Queue Slot';
    case 'CATALOG_BACKLOG_URL_REFRESH':
      return 'Awaiting Queue Slot (URL refreshes on turn)';
    case 'RECONCILIATION_REQUIRED':
      return 'Needs Reconciliation';
    case 'LOGIN_GATED':
      return 'Login-Gated (Direct)';
    case 'RATE_LIMITED':
      return 'Rate-Limited';
    case 'TRANSIENT_ERROR':
      return 'Temporary Error';
    default:
      return status ? status.replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()) : 'Processing';
  }
}
