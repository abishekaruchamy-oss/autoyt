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
        label: 'Live on Shorts',
      };
    case 'VERIFYING_YOUTUBE_PUBLICATION':
    case 'VERIFYING_UPLOAD':
      return {
        bg: 'bg-teal-500/10',
        text: 'text-teal-400',
        border: 'border-teal-500/20',
        label: 'Verifying Public Upload',
      };
    case 'UPLOADING_TO_YOUTUBE':
    case 'UPLOADING_YOUTUBE':
      return {
        bg: 'bg-blue-500/10',
        text: 'text-blue-400',
        border: 'border-blue-500/20',
        label: 'Uploading to YouTube',
      };
    case 'PREPARING_YOUTUBE_METADATA':
      return {
        bg: 'bg-blue-500/10',
        text: 'text-blue-300',
        border: 'border-blue-500/20',
        label: 'Preparing Metadata',
      };
    case 'STORED_IN_DRIVE':
    case 'STORED_DRIVE':
      return {
        bg: 'bg-cyan-500/10',
        text: 'text-cyan-400',
        border: 'border-cyan-500/20',
        label: 'Saved to Drive',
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
    case 'MEDIA_AVAILABLE':
      return {
        bg: 'bg-emerald-500/10',
        text: 'text-emerald-300',
        border: 'border-emerald-500/20',
        label: 'Media Ready',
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
    case 'RETRYING':
      return {
        bg: 'bg-amber-500/10',
        text: 'text-amber-400',
        border: 'border-amber-500/20',
        label: 'Retrying',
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
