import { Repository } from '../db/repository';
/**
 * rateLimiter.ts
 *
 * Respectful Rate Limiting, Request Spacing, Exponential Backoff, and
 * Circuit Breaker for AutoShorts Instagram Media Resolvers.
 *
 * Strict Compliance:
 * - Never uses header spoofing, browser impersonation, cookie persistence,
 *   rotating proxies, or anti-bot evasion.
 * - Enforces conservative request pacing.
 * - Detects HTTP 429 and honors Retry-After headers.
 * - Implements bounded exponential backoff.
 * - Employs a fail-safe Circuit Breaker to stop hammering upstream services
 *   when access challenges or rate limits occur.
 */

export interface CircuitBreakerState {
  state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  consecutiveFailures: number;
  lastFailureTime?: number;
  openUntilTime?: number;
  lastReason?: string;
}

/**
 * Parses standard HTTP Retry-After header value into integer seconds.
 * Supports integer seconds format and RFC 7231 / HTTP-date format.
 */
export function parseRetryAfterHeader(headerValue?: string | null): number | undefined {
  if (!headerValue || typeof headerValue !== 'string') return undefined;
  const trimmed = headerValue.trim();
  if (!trimmed) return undefined;

  // Case 1: Numeric seconds (e.g. "60", "120")
  if (/^\d+$/.test(trimmed)) {
    const seconds = parseInt(trimmed, 10);
    return seconds >= 0 ? seconds : undefined;
  }

  // Case 2: HTTP-date (e.g. "Wed, 21 Oct 2026 07:28:00 GMT")
  try {
    const dateMs = Date.parse(trimmed);
    if (!isNaN(dateMs)) {
      const diffSeconds = Math.ceil((dateMs - Date.now()) / 1000);
      return Math.max(0, diffSeconds);
    }
  } catch {
    // Ignore date parse errors
  }

  return undefined;
}

/**
 * Calculates bounded exponential backoff delay in milliseconds.
 */
export function calculateExponentialBackoff(
  retryCount: number,
  baseDelayMs: number = 2000,
  maxDelayMs: number = 30000,
  retryAfterSeconds?: number
): number {
  const count = Math.max(0, retryCount);
  const exponential = baseDelayMs * Math.pow(2, count);
  let delay = Math.min(maxDelayMs, exponential);

  if (typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0) {
    const retryAfterMs = retryAfterSeconds * 1000;
    delay = Math.min(maxDelayMs, Math.max(delay, retryAfterMs));
  }

  return delay;
}

// Global timestamp tracker for respectful request pacing
let lastPublicRequestTime = 0;

/**
 * Enforces configurable sequential request spacing to avoid burst requests.
 */
export async function throttleResolverRequest(
  customSpacingMs?: number
): Promise<{ waitedMs: number }> {
  const envSpacing = process.env.RESOLVER_REQUEST_SPACING_MS
    ? parseInt(process.env.RESOLVER_REQUEST_SPACING_MS, 10)
    : 2500;
  const minSpacing = typeof customSpacingMs === 'number' ? customSpacingMs : envSpacing;

  const now = Date.now();
  const elapsed = now - lastPublicRequestTime;
  let waitedMs = 0;

  if (elapsed < minSpacing) {
    waitedMs = minSpacing - elapsed;
    await new Promise((resolve) => setTimeout(resolve, waitedMs));
  }

  lastPublicRequestTime = Date.now();
  return { waitedMs };
}

/**
 * Circuit breaker protecting upstream providers against repeated failures.
 */
export class ProviderCircuitBreaker {
  readonly providerName: string;
  private readonly failureThreshold: number;
  private readonly defaultCooldownMs: number;
  private consecutiveFailures: number = 0;
  private state: 'CLOSED' | 'OPEN' | 'HALF_OPEN' = 'CLOSED';
  private openUntilTime: number = 0;
  private lastReason?: string;

  constructor(
    providerName: string,
    failureThreshold: number = 3,
    defaultCooldownMs: number = 60000
  ) {
    this.providerName = providerName;
    this.failureThreshold = failureThreshold;
    this.defaultCooldownMs = defaultCooldownMs;
  }

  /**
   * Checks whether a request can be executed through this provider.
   */
  canExecute(): { allowed: boolean; retryAfterSeconds?: number; reason?: string } {
    const now = Date.now();

    if (this.state === 'OPEN') {
      if (now >= this.openUntilTime) {
        // Cooldown expired; transition to HALF_OPEN to trial a single request
        this.state = 'HALF_OPEN';
        return { allowed: true };
      }

      const retryAfterSeconds = Math.ceil((this.openUntilTime - now) / 1000);
      return {
        allowed: false,
        retryAfterSeconds,
        reason: `Circuit breaker for ${this.providerName} is OPEN due to repeated access restrictions (${this.consecutiveFailures} failures). Cooldown active for ${retryAfterSeconds}s (${this.lastReason || 'upstream throttled'}).`,
      };
    }

    if (this.state === 'HALF_OPEN') {
      return {
        allowed: false,
        retryAfterSeconds: 5,
        reason: 'Circuit breaker for ' + this.providerName + ' is in HALF_OPEN trial mode. A single trial request is already in progress.',
      };
    }

    return { allowed: true };
  }

  /**
   * Records a successful operation, resetting failure counter and closing the circuit.
   */
  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
    this.openUntilTime = 0;
    this.lastReason = undefined;
  }

  /**
   * Records an access failure (e.g. HTTP 429, 403, 401, or login challenge).
   */
  recordFailure(
    failureType: 'RATE_LIMITED' | 'LOGIN_GATED' | 'ACCESS_RESTRICTED' | 'ERROR',
    retryAfterSeconds?: number,
    reason?: string
  ): void {
    this.consecutiveFailures++;
    this.lastReason = reason || failureType;

    const cooldownMs =
      typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0
        ? retryAfterSeconds * 1000
        : this.defaultCooldownMs;

    if (this.state === 'HALF_OPEN' || this.consecutiveFailures >= this.failureThreshold) {
      this.state = 'OPEN';
      this.openUntilTime = Date.now() + cooldownMs;
    }
  }

  /**
   * Returns current internal state snapshot.
   */
  getState(): CircuitBreakerState {
    return {
      state: this.state,
      consecutiveFailures: this.consecutiveFailures,
      openUntilTime: this.openUntilTime,
      lastReason: this.lastReason,
    };
  }

  /**
   * Manually resets the circuit breaker.
   */
  reset(): void {
    this.consecutiveFailures = 0;
    this.state = 'CLOSED';
    this.openUntilTime = 0;
    this.lastReason = undefined;
  }
}

/**
 * Singleton circuit breaker for public Instagram resolution.
 */
export const publicResolverCircuitBreaker = new ProviderCircuitBreaker(
  'PUBLIC_IG_NATIVE',
  3,
  60000
);


export interface PacedSlotExecution {
  allowed: boolean;
  reservedSlotMs?: number;
  waitedMs?: number;
  error?: string;
}

/**
 * Coordinates global Instagram outbound request pacing across all Cloudflare Worker isolates.
 * 1. Checks circuit breaker. If OPEN, blocks execution immediately.
 * 2. Obtains atomic slot reservation from D1 coordinator (or fails closed).
 * 3. Enforces wait until reserved timestamp.
 * 4. Re-checks remaining delay immediately before allowing request execution.
 * 5. Guarantees request is never sent earlier than its reserved slot.
 */
export async function coordinateGlobalInstagramRequest(
  customSpacingMs?: number
): Promise<PacedSlotExecution> {
  // 1. Circuit breaker guard
  const cbCheck = publicResolverCircuitBreaker.canExecute();
  if (!cbCheck.allowed) {
    return {
      allowed: false,
      error: cbCheck.reason || 'Circuit breaker is OPEN or in trial mode.',
    };
  }

  // 2. Atomic D1 reservation
  const envSpacing = process.env.RESOLVER_REQUEST_SPACING_MS
    ? parseInt(process.env.RESOLVER_REQUEST_SPACING_MS, 10)
    : 2500;
  const spacingMs = typeof customSpacingMs === 'number' ? customSpacingMs : envSpacing;

  const reservation = await Repository.reserveGlobalInstagramSlot(spacingMs);
  if (!reservation.success || typeof reservation.reservedSlotMs !== 'number') {
    // FAIL CLOSED: Do not send an unreserved Instagram request
    return {
      allowed: false,
      error: reservation.error || 'D1 Global Coordinator: Failed to obtain atomic slot reservation.',
    };
  }

  const { reservedSlotMs } = reservation;
  let now = Date.now();
  let totalWaited = 0;

  // 3. Wait until reserved timestamp
  if (reservedSlotMs > now) {
    const delay = reservedSlotMs - now;
    await new Promise((resolve) => setTimeout(resolve, delay));
    totalWaited += delay;
  }

  // 4. Recheck remaining delay immediately before returning
  now = Date.now();
  if (reservedSlotMs > now) {
    const extraDelay = reservedSlotMs - now;
    await new Promise((resolve) => setTimeout(resolve, extraDelay));
    totalWaited += extraDelay;
  }

  // Also update local timestamp for isolate-level pacing
  lastPublicRequestTime = Date.now();

  return {
    allowed: true,
    reservedSlotMs,
    waitedMs: totalWaited,
  };
}
