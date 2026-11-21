# AUTOSHORTS PHASE 10.3: D1 GLOBAL INSTAGRAM REQUEST COORDINATOR ARCHITECTURE
## Master Specification: Cross-Isolate Concurrency, Dispatch Gate, Queue Leases & Zero-Budget Invariants

---

## 1. Executive Summary & Objective

In Cloudflare Workers, incoming webhooks and queue consumers run across independent, distributed, isolated V8 contexts ("Worker isolates"). While in-memory rate limiters or mutexes (`setTimeout`, in-memory timestamps) can pace requests within a single isolate, they cannot prevent simultaneous outbound bursts when multiple isolates process queue items concurrently.

Furthermore, naive reservation models that merely assign mathematical timestamp slots (e.g., $T_0, T_0 + 2500, T_0 + 5000$) fail in production because:
1. **Network & D1 Round-Trip Latency Drift**: A predecessor worker delayed by 150ms during D1 execution actually dispatches at $T_0 + 150$ms. If the successor worker dispatches on its mathematical schedule at $T_0 + 2500$ms, the inter-request gap drops to 2,350ms ($< 2,500$ms), causing upstream Instagram rate limiting (HTTP 429).
2. **Queue Lease Expiry Conflict**: The bulk queue enforces a 180-second lease. A burst of 100 queued items scheduled at 2.5s intervals spans 247.5 seconds. Without active heartbeats during coordinator waiting, workers waiting $> 180$s lose their lease, leading to duplicate execution.

AutoShorts Phase 10.3 resolves these distributed systems challenges using an **Atomic Two-Phase Global Coordinator backed by Cloudflare D1**, guaranteeing that:
$$\text{Actual HTTP Dispatch}(N+1) - \text{Actual HTTP Dispatch}(N) \ge 2,500\text{ ms}$$
measured at the exact outbound `fetch()` invocation boundary across all independent Worker isolates.

---

## 2. Global Dispatch Coordinator Architecture

The coordination architecture consists of two distinct phases:

```
[ Incoming Request / Queue Job ]
                 │
                 ▼
┌─────────────────────────────────┐
│ Phase 1: Slot Reservation       │  Atomic D1 UPDATE: Allocates order & tentative slot
│ Repository.reserveGlobalSlot    │  MAX(now, next_available_slot) + 2500ms
└────────────────┬────────────────┘
                 │
                 ▼
┌─────────────────────────────────┐
│ Tentative Slot Delay & Heartbeat│  Worker sleeps until designated slot
│ Chunked sleep + Queue Heartbeat │  Every 30s: Repository.renewQueueItemLease()
└────────────────┬────────────────┘
                 │
                 ▼
┌─────────────────────────────────┐
│ Phase 2: Exclusive Dispatch Gate│  Atomic D1 UPDATE with RETURNING at fetch() boundary:
│ Repository.tryAcquireDispatchGate  WHERE now >= next_allowed AND active_token IS NULL
└────────────────┬────────────────┘
                 │ (Wait & backoff if predecessor delayed)
                 ▼
┌─────────────────────────────────┐
│ Outbound HTTP Fetch             │  Outbound Instagram resolution executed exclusively
│ performPublicHttpsGet(...)      │  while holding active_dispatch_token
└────────────────┬────────────────┘
                 │
                 ▼
┌─────────────────────────────────┐
│ Gate Release (finally)          │  active_dispatch_token = NULL
│ Repository.releaseDispatchGate  │  next_allowed_dispatch_ms preserved
└─────────────────────────────────┘
```

### Phase 1: Queue Admission & Slot Reservation
- Stored in `integrations_config` (`service_name = 'meta'`).
- Calculates `MAX(now_ms, next_available_slot_ms) + spacingMs`.
- Generates a unique `reservationToken = crypto.randomUUID()`.
- Prevents 100 workers from concurrently polling D1.

### Phase 2: Exclusive Dispatch Gate (At Fetch Boundary)
Immediately before calling `fetch()`:
- Worker calls `Repository.tryAcquireDispatchGate(token, nowMs, spacingMs, ttlMs)`.
- Enforces mutual exclusion: strictly 1 worker may hold `active_dispatch_token` at any instant.
- Statically stamps `last_actual_dispatch_ms = nowMs` and `next_allowed_dispatch_ms = nowMs + spacingMs`.
- If a predecessor experienced latency and dispatched late, the successor's gate attempt is denied (`acquired: false, waitMs: remaining`), dynamically enforcing the full 2,500ms spacing from the actual dispatch moment.

---

## 3. D1 Atomic Coordination SQL

Both coordination phases use single atomic SQL statements with `RETURNING`, completely avoiding separate `SELECT`-then-`UPDATE` race conditions.

### Phase 1 Reservation SQL:
```sql
UPDATE integrations_config
SET 
  config_data = json_set(
    config_data,
    '$.next_available_slot_ms',
    MAX(?1, COALESCE(CAST(json_extract(config_data, '$.next_available_slot_ms') AS INTEGER), 0)) + ?2,
    '$.last_reserved_at_iso',
    datetime('now')
  ),
  updated_at = datetime('now')
WHERE service_name = 'meta'
RETURNING 
  (CAST(json_extract(config_data, '$.next_available_slot_ms') AS INTEGER) - ?2) AS reserved_slot_ms,
  config_data;
```

### Phase 2 Dispatch Gate Acquisition SQL:
```sql
UPDATE integrations_config
SET config_data = json_set(
  config_data,
  '$.active_dispatch_token', ?1,
  '$.active_dispatch_expires_at', ?2 + ?3,
  '$.last_actual_dispatch_ms', ?2,
  '$.next_allowed_dispatch_ms', ?2 + ?4,
  '$.last_dispatch_at_iso', datetime('now')
),
updated_at = datetime('now')
WHERE service_name = 'meta'
  AND (
    json_extract(config_data, '$.next_allowed_dispatch_ms') IS NULL
    OR ?2 >= CAST(json_extract(config_data, '$.next_allowed_dispatch_ms') AS INTEGER)
  )
  AND (
    json_extract(config_data, '$.active_dispatch_token') IS NULL
    OR json_extract(config_data, '$.active_dispatch_token') = ?1
    OR ?2 >= COALESCE(CAST(json_extract(config_data, '$.active_dispatch_expires_at') AS INTEGER), 0)
  )
RETURNING 
  CAST(json_extract(config_data, '$.last_actual_dispatch_ms') AS INTEGER) as actual_dispatch_ms,
  CAST(json_extract(config_data, '$.next_allowed_dispatch_ms') AS INTEGER) as next_allowed_ms;
```

### Phase 2 Gate Release SQL:
```sql
UPDATE integrations_config
SET config_data = json_set(config_data, '$.active_dispatch_token', null),
    updated_at = datetime('now')
WHERE service_name = 'meta'
  AND json_extract(config_data, '$.active_dispatch_token') = ?1;
```

---

## 4. Crash Recovery, Deadlocks & Fail-Closed Guarantees

1. **Worker Crash Before Gate Acquisition**:
   If a worker reserves a slot and crashes before acquiring the dispatch gate, `active_dispatch_token` remains unset. The next worker scheduled 2,500ms later acquires the gate normally without deadlocking.
2. **Worker Crash During HTTP Dispatch**:
   If a worker acquires the gate and crashes mid-request, `active_dispatch_expires_at` (15,000ms TTL) automatically expires. Subsequent workers automatically reclaim the gate without manual operator intervention.
3. **Database Timeout / Error**:
   All database errors (timeout, quota limit, missing row, JSON corruption) fail closed immediately. An unreserved or unconfirmed request is **never** sent to Instagram.
4. **Circuit Breaker Integration**:
   The `ProviderCircuitBreaker` (`CLOSED` -> `OPEN` -> `HALF_OPEN`) acts as an immediate guard before querying D1. When `OPEN`, outbound requests are rejected instantly without consuming D1 writes.

---

## 5. Queue Lease Integration & Token Fencing

- **Long Wait Support**: In `BulkQueueService.processNextItem`, when an item is claimed, background heartbeats renew `bulk_queue_items.lease_expires_at` every 30 seconds via `Repository.renewQueueItemLease`. Even for 100-Reel batches waiting 247.5s, leases do not expire.
- **Stale Worker Fencing**: When updating queue items via `Repository.updateBulkQueueItem`, workers pass `expectedLeaseToken`. If a worker stalled and its lease was superseded, the update condition `WHERE id = ? AND lease_token = ?` affects 0 rows, preventing stale workers from overwriting newly claimed work.

---

## 6. D1 Quota Consumption & Zero-Budget Invariants

Each coordinated Instagram Reel lifecycle consumes:
1. `reserveGlobalInstagramSlot`: 1 write.
2. `tryAcquireDispatchGate`: 1 write.
3. `releaseDispatchGate`: 1 write.
4. Bulk queue claim + completion: 2 writes.

Total writes per Reel: **3 to 5 writes**.

| Daily Volume | Writes / Day | Cloudflare Free Daily Quota (100,000) | % Free Quota | Monthly Spend |
| :--- | :--- | :--- | :--- | :--- |
| **10 Reels / day** | 30 - 50 writes | 100,000 writes/day | **0.03%** | **₹0 / $0** |
| **50 Reels / day** | 150 - 250 writes | 100,000 writes/day | **0.15%** | **₹0 / $0** |
| **100 Reels / day** | 300 - 500 writes | 100,000 writes/day | **0.30%** | **₹0 / $0** |
| **500 Reels / day** | 1,500 - 2,500 writes | 100,000 writes/day | **1.50%** | **₹0 / $0** |

**Zero-Budget Conclusion**: At 100 Reels/day, AutoShorts consumes less than 0.5% of Cloudflare D1 free daily write quota. 100% within the free tier.

---

## 7. Verification & Test Execution

Execute dedicated test suites locally:

```bash
# 1. Run Phase 10.3 D1 Global Coordinator Test Suite (27 test cases)
npm run test:d1-coordinator

# 2. Run Safe Media Resolution Suite (15 test cases)
npm run test:media-safety

# 3. Run Bulk Queue Sequential Processing Suite (12 test cases)
npm run test:bulk

# 4. Run TypeScript Compilation Check
npx tsc --noEmit

# 5. Run All Project Regression Test Suites
npm run test:all
```

---

## 8. Documented Architectural Limitations

1. **SQLite Monotonic Sub-Second Precision**: In local emulated environments or edge nodes without sub-second hardware RTC synchronization, minimum spacing is bounded by the SQLite clock resolution (typically 1 ms). A 20ms safety margin is applied in production.
2. **Instagram Platform Gating**: In compliance with anti-bot and platform terms of service, age-gated and login-walled media are reported honestly as `LOGIN_GATED` / `RESOLVER_UNAVAILABLE` without scraping bypasses or proxy rotation.
