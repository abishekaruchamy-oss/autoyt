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

/**
 * Computes bounded exponential backoff with jitter: 15m -> 1h -> 6h -> 24h max (+/-15% jitter).
 */
export function computeBoundedRetryBackoffMs(
  consecutiveFailures: number,
  retryAfterSeconds?: number,
  jitterSeed: number = Math.random()
): number {
  if (typeof retryAfterSeconds === 'number' && retryAfterSeconds > 0) {
    return Math.min(24 * 60 * 60 * 1000, Math.max(1000, retryAfterSeconds * 1000));
  }
  const scheduleMinutes = [15, 60, 360, 1440];
  const idx = Math.min(scheduleMinutes.length - 1, Math.max(0, consecutiveFailures - 1));
  const baseMs = scheduleMinutes[idx] * 60 * 1000;
  const clampedSeed = Math.max(0, Math.min(1, jitterSeed));
  return Math.round(baseMs * (0.85 + clampedSeed * 0.3));
}

export async function canExecutePublicCircuitD1(
  nowMs: number = Date.now()
): Promise<{ allowed: boolean; retryAfterSeconds?: number; reason?: string }> {
  const mem = publicResolverCircuitBreaker.canExecute();
  if (!mem.allowed) return mem;

  const d1Check = await Repository.canExecuteProviderCircuit('PUBLIC_IG_NATIVE', nowMs);
  if (!d1Check.allowed) {
    return {
      allowed: false,
      retryAfterSeconds: d1Check.retryAfterSeconds,
      reason: d1Check.reason,
    };
  }
  return { allowed: true };
}

export async function recordPublicCircuitSuccessD1(nowMs: number = Date.now()): Promise<void> {
  publicResolverCircuitBreaker.recordSuccess();
  await Repository.recordProviderCircuitSuccess('PUBLIC_IG_NATIVE', nowMs);
}

export async function recordPublicCircuitFailureD1(
  failureType: 'RATE_LIMITED' | 'LOGIN_GATED' | 'ACCESS_RESTRICTED' | 'ERROR',
  retryAfterSeconds?: number,
  reason?: string,
  nowMs: number = Date.now()
): Promise<void> {
  publicResolverCircuitBreaker.recordFailure(failureType, retryAfterSeconds, reason);
  await Repository.recordProviderCircuitFailure('PUBLIC_IG_NATIVE', {
    failureType,
    reason: reason || failureType,
    retryAfterSeconds,
    failureThreshold: 3,
    nowMs,
  });
}


export interface QueueHeartbeatContext {
  itemId: string;
  leaseToken: string;
}

/**
 * Active Dispatch Lock Controller & Heartbeat Manager.
 * Heartbeats active_dispatch_expires_at every 5s while outbound network requests
 * are in flight, and provides an AbortSignal to cancel requests if the lock is lost.
 */
export class DispatchLockController {
  private renewTimer: any = null;
  private abortController = new AbortController();
  private isLost = false;

  constructor(
    public readonly token: string,
    public readonly spacingMs: number = 2500,
    public readonly ttlMs: number = 15000
  ) {}

  get signal(): AbortSignal {
    return this.abortController.signal;
  }

  get aborted(): boolean {
    return this.abortController.signal.aborted;
  }

  startHeartbeat(intervalMs: number = 5000): void {
    if (this.renewTimer) return;
    this.renewTimer = setInterval(async () => {
      try {
        const ok = await Repository.renewDispatchGateLock(
          this.token,
          Date.now(),
          this.ttlMs,
          this.spacingMs
        );
        if (!ok) {
          this.isLost = true;
          this.abortController.abort(
            new Error('[FENCING_ERROR] Dispatch lock expired or superseded in D1. Aborting in-flight request.')
          );
        }
      } catch (err: any) {
        this.isLost = true;
        this.abortController.abort(
          new Error(`[FENCING_ERROR] Failed to renew dispatch lock: ${err?.message || err}`)
        );
      }
    }, intervalMs);
  }

  stopHeartbeat(): void {
    if (this.renewTimer) {
      clearInterval(this.renewTimer);
      this.renewTimer = null;
    }
  }

  async checkFencing(): Promise<boolean> {
    if (this.isLost || this.abortController.signal.aborted) return false;
    const held = await Repository.isDispatchGateHeld(this.token, Date.now());
    if (!held) {
      this.isLost = true;
      this.abortController.abort(
        new Error('[FENCING_ERROR] Dispatch lock is no longer held according to D1 fencing verification.')
      );
      return false;
    }
    return true;
  }

  async release(): Promise<void> {
    this.stopHeartbeat();
    await Repository.releaseDispatchGate(this.token);
  }
}

export interface PacedSlotExecution {
  allowed: boolean;
  reservedSlotMs?: number;
  actualDispatchMs?: number;
  waitedMs?: number;
  error?: string;
  dispatchToken?: string;
  controller?: DispatchLockController;
}

/**
 * Coordinates global Instagram outbound request pacing across all Cloudflare Worker isolates.
 * 1. Checks circuit breaker. If OPEN, blocks execution immediately.
 * 2. Obtains atomic slot reservation from D1 coordinator (or fails closed).
 * 3. Enforces wait until reserved timestamp while heartbeating queue item lease.
 * 4. Acquires exclusive D1 dispatch gate to enforce T_dispatch(N+1) - T_dispatch(N) >= spacingMs.
 * 5. Returns active dispatchToken for cleanup via releaseGlobalInstagramSlot.
 */
export async function coordinateGlobalInstagramRequest(
  customSpacingMs?: number,
  queueContext?: QueueHeartbeatContext
): Promise<PacedSlotExecution> {
  // 1. Circuit breaker guard
  const cbCheck = publicResolverCircuitBreaker.canExecute();
  if (!cbCheck.allowed) {
    return {
      allowed: false,
      error: cbCheck.reason || 'Circuit breaker is OPEN or in trial mode.',
    };
  }

  // 2. Validate active queue lease if in queue context
  if (queueContext && queueContext.itemId && queueContext.leaseToken) {
    const valid = await Repository.renewQueueItemLease(
      queueContext.itemId,
      queueContext.leaseToken,
      180_000
    );
    if (!valid) {
      return {
        allowed: false,
        error: 'Queue lease is invalid, revoked, or superseded before coordination.',
      };
    }
  }

  // 3. Atomic D1 reservation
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
  let totalWaited = 0;

  // 3. Queue lease heartbeat setup while waiting for slot
  let leaseLost = false;
  let heartbeatTimer: any = null;

  if (queueContext && queueContext.itemId && queueContext.leaseToken) {
    heartbeatTimer = setInterval(async () => {
      try {
        const renewed = await Repository.renewQueueItemLease(
          queueContext.itemId,
          queueContext.leaseToken,
          180_000
        );
        if (!renewed) {
          leaseLost = true;
        }
      } catch {
        leaseLost = true;
      }
    }, 15_000);
  }

  try {
    // Wait until scheduled slot timestamp
    let now = Date.now();
    if (reservedSlotMs > now) {
      const initialDelay = reservedSlotMs - now;
      await new Promise((resolve) => setTimeout(resolve, initialDelay));
      totalWaited += initialDelay;
    }

    if (leaseLost) {
      return {
        allowed: false,
        error: 'Queue lease lost or revoked while waiting for coordinator slot.',
      };
    }

    // 4. Atomic Exclusive Dispatch Gate Acquisition
    // Guarantees actual outbound dispatch spacing >= spacingMs regardless of predecessor latency or clock jitter
    const dispatchToken = crypto.randomUUID();
    let acquired = false;
    let gateAttempts = 0;
    const maxGateAttempts = 50;
    let lastGateError: string | undefined;
    let actualDispatchMs: number | undefined;

    while (!acquired && gateAttempts < maxGateAttempts) {
      if (leaseLost) {
        return {
          allowed: false,
          error: 'Queue lease lost or revoked while acquiring dispatch gate.',
        };
      }

      gateAttempts++;
      const gateResult = await Repository.tryAcquireDispatchGate(
        dispatchToken,
        Date.now(),
        spacingMs
      );

      if (gateResult.acquired) {
        acquired = true;
        actualDispatchMs = gateResult.actualDispatchMs;
        break;
      }

      if (gateResult.error) {
        lastGateError = gateResult.error;
        if (
          gateResult.error === 'MISSING_ROW' ||
          gateResult.error.includes('quota') ||
          gateResult.error.includes('timed out')
        ) {
          // Strict fail-closed on database errors
          return {
            allowed: false,
            error: 'D1 Coordinator dispatch gate error: ' + gateResult.error,
          };
        }
      }

      const waitStep = Math.max(50, Math.min(gateResult.waitMs || 100, 2500));
      await new Promise((resolve) => setTimeout(resolve, waitStep));
      totalWaited += waitStep;

      if (queueContext && queueContext.itemId && queueContext.leaseToken) {
        const stillValid = await Repository.renewQueueItemLease(
          queueContext.itemId,
          queueContext.leaseToken,
          180_000
        );
        if (!stillValid) {
          leaseLost = true;
          return {
            allowed: false,
            error: 'Queue lease lost or revoked during dispatch gate wait.',
          };
        }
      }
    }

    if (!acquired) {
      return {
        allowed: false,
        error: lastGateError || 'D1 Coordinator: Timed out waiting for exclusive dispatch gate.',
      };
    }

    // Also update local timestamp for isolate-level pacing
    lastPublicRequestTime = Date.now();

    const controller = new DispatchLockController(dispatchToken, spacingMs, 15000);
    return {
      allowed: true,
      reservedSlotMs,
      actualDispatchMs,
      waitedMs: totalWaited,
      dispatchToken,
      controller,
    };
  } finally {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
    }
  }
}

/**
 * Releases the active dispatch gate token in Cloudflare D1.
 */
export async function releaseGlobalInstagramSlot(dispatchToken?: string): Promise<void> {
  if (dispatchToken) {
    await Repository.releaseDispatchGate(dispatchToken);
  }
}
